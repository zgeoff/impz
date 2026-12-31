import { formatImpRef } from '@impz/api';
import type { ImpAttributes } from '@impz/api';
import { toTagged, waitUntil } from '@zgeoff/std';
import type { Clock } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { Handlers, HostCall, PartCaller } from '../../api/types';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { ImpID, Stop, Trx } from '../../core/tables/types';
import { showTicket } from './show-ticket';
import type { MoveTickets } from './tickets/create-move-tickets';
import type { TicketQueries } from './tickets/create-ticket-queries';
import { isTicketOpen } from './tickets/is-ticket-open';
import type { MoveTicket } from './tickets/types';
import { toSendRefusal } from './to-send-refusal';
import type { TrustBundle } from './trust/create-trust-bundle';
import type { TrustedIssuer } from './trust/types';

type Principal = PartCaller['principal'];

export interface MoveCallDeps {
  readonly queries: TicketQueries;
  readonly readTickets: () => MoveTickets;
  readonly trust: Pick<TrustBundle, 'listIssuers'>;

  // an imp as an access check needs it, also while a claim hides it
  readonly readImp: (id: string) => Promise<ImpAttributes | null>;

  // Whether the caller manages the imp or this host. It throws once the caller's credential is gone.
  readonly probeManager: (principal: Principal, impID: string, trx: Trx) => Promise<boolean>;

  // a caller as a ticket keeps it, and null for one with no stable identity
  readonly formatCaller: (principal: Principal) => string | null;
  readonly clock: Pick<Clock, 'now' | 'sleep'>;

  // aborts when impd stops
  readonly stopping: Stop;
}

interface MoveRef {
  readonly ticket?: string;
  readonly id?: string;
}

interface Sight {
  readonly caller: PartCaller;
  readonly nowMs: number;
}

// What a client asks about moves. A ticket shows to whoever may read its imp, sent it or manages the
// host, and to anybody else there is no such move.
export function createMoveCalls(deps: MoveCallDeps): Handlers<'moves'>['moves'] {
  const isSender = (ticket: MoveTicket, principal: Principal): boolean => {
    const caller = deps.formatCaller(principal);

    return caller !== null && ticket.side === 'source' && ticket.row.sentBy === caller;
  };

  const probeSight = async (ticket: MoveTicket, sight: Sight): Promise<boolean> => {
    const access = sight.caller.access;

    if (access.isHostManager(sight.nowMs) || isSender(ticket, sight.caller.principal)) {
      return true;
    }

    const imp = await deps.readImp(ticket.row.impID);

    return imp !== null && access.decideImp(imp, 'read', sight.nowMs) === null;
  };

  const readShown = async (ref: MoveRef, call: HostCall): Promise<MoveTicket | Refused> => {
    const ticket = await (ref.ticket === undefined
      ? deps.queries.readLastTicket(toTagged<ImpID>(ref.id ?? ''))
      : deps.queries.readTicket(ref.ticket));

    const sight = await call.readCaller();

    if (ticket === null) {
      return refuseUnknown(ref);
    }

    const isShown = await probeSight(ticket, sight);

    return isShown ? ticket : refuseUnknown(ref);
  };

  const waitForTicket = async (
    id: string,
    wait: Readonly<{
      isDone: (ticket: MoveTicket) => boolean;
      signal: AbortSignal;
      deadlineMs?: number;
    }>,
  ): Promise<void> => {
    await waitUntil({
      ...wait,
      read: () => requireTicket(deps, id),
      onChange: deps.readTickets().onChange,
      clock: deps.clock,
    });
  };

  const showOne = async (ticket: MoveTicket) => {
    const hosts = await deps.trust.listIssuers();

    return showTicket(ticket, hosts);
  };

  return {
    // The answer waits for the end of the move. The move goes on without the caller.
    send: async (input, call) => {
      const hosts = await deps.trust.listIssuers();

      const to = findHost(hosts, input.to);
      const name = formatImpRef(call.imp);

      if (to === null) {
        return buildRefused(
          'UNTRUSTED_HOST',
          `${input.to} is not a trusted host here: run impz hosts trust with its key`,
        );
      }

      const ticket = await deps.readTickets().sendImp({
        imp: call.imp,
        by: call.by,
        sentBy: deps.formatCaller(call.caller.principal),
        to,
        isStopped: input.stop === true,
      });

      if (isRefused(ticket)) {
        return toSendRefusal(ticket, name);
      }

      try {
        await waitForTicket(ticket, {
          isDone: (each) => !isTicketOpen(each),
          signal: deps.stopping,
        });
      } catch (error) {
        if (deps.stopping.aborted) {
          return buildRefused(
            'SERVICE_UNAVAILABLE',
            `impd is stopping, and the move ${ticket} of ${name} goes on once it is back`,
          );
        }

        throw error;
      }

      const last = await requireTicket(deps, ticket);
      const ended = await showOne(last);

      return ended.why === null
        ? { ticket }
        : toSendRefusal(buildRefused(ended.why.code, ended.why.message), name);
    },

    status: async (input, call) => {
      const found = await readShown(input, call);

      if (isRefused(found)) {
        return found;
      }

      const waitSeconds = input.waitSeconds ?? 0;

      if (waitSeconds === 0 || !isTicketOpen(found)) {
        return showOne(found);
      }

      await waitForTicket(found.row.id, {
        isDone: (each) => each.row.phase !== found.row.phase,
        signal: call.signal,
        deadlineMs: deps.clock.now() + waitSeconds * 1000,
      });

      // the caller's rights may have gone while it waited
      const later = await readShown({ ticket: found.row.id }, call);

      return isRefused(later) ? later : showOne(later);
    },

    list: async (_input, call) => {
      const open = await deps.queries.listOpenTickets();
      const hosts = await deps.trust.listIssuers();
      const sight = await call.readCaller();

      const checked = await Promise.all(
        open.map(async (ticket) => ({ ticket, isShown: await probeSight(ticket, sight) })),
      );

      return checked.filter((each) => each.isShown).map((each) => showTicket(each.ticket, hosts));
    },

    abort: async (input, call) => {
      const found = await readShown(input, call);

      if (isRefused(found)) {
        return found;
      }

      const row = found.row;
      const imp = { id: row.impID, name: row.impName, project: row.impProject };

      call.recordImp(imp);

      const principal = call.caller.principal;

      const refused = await deps.readTickets().abortMove(found, async (trx) => {
        const isManager = await deps.probeManager(principal, row.impID, trx);

        return isManager || isSender(found, principal)
          ? null
          : buildRefused('FORBIDDEN', `you may not give up the move of ${formatImpRef(imp)}`);
      });

      if (refused !== null) {
        return refused.code === 'CONFLICT'
          ? buildRefused('CONFLICT', refused.message, { kind: 'move', name: row.id })
          : refused;
      }

      const ended = await requireTicket(deps, row.id);

      return showOne(ended);
    },
  };
}

function refuseUnknown(ref: MoveRef): Refused {
  const name = ref.ticket ?? ref.id ?? '';

  return buildRefused('NOT_FOUND', `no move ${name} is on record here`, { kind: 'move', name });
}

async function requireTicket(deps: Pick<MoveCallDeps, 'queries'>, id: string): Promise<MoveTicket> {
  const ticket = await deps.queries.readTicket(id);

  invariant(ticket, `the ticket ${id} stays on record for weeks`);

  return ticket;
}

function findHost(hosts: readonly TrustedIssuer[], to: string): TrustedIssuer | null {
  return hosts.find((host) => host.issuer === to || host.name === to) ?? null;
}
