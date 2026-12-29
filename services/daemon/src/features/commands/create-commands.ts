import { EXEC_CLOSE_RESTARTING, EXEC_PATH, EXEC_TICKET_PARAM } from '@impz/api';
import type { Call, Caller, Handlers, UpgradeRoute } from '../../api/types';
import type { Principal } from '../../platform/caller/types';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { toImpAttributes } from '../../platform/db/to-imp-attributes';
import { buildNotFoundError } from '../../platform/errors/build-not-found-error';
import type { ApiAudit } from '../../services/access/audit/api-audit';
import { isCallerLive } from '../../services/access/auth/revocations';
import type { Revocations } from '../../services/access/auth/revocations';
import { requireImpChange } from '../../services/access/principal/require-imp-change';
import { createExecSession } from '../../vm/guest-channels/exec-session';
import type { ExecBackend } from '../../vm/guest-channels/exec-session';
import { buildAuditedBackend } from './build-audited-backend';
import { createFileApi } from './create-file-api';
import { createReadTicketHolder } from './create-read-ticket-holder';
import { buildGrantedBackend } from './exec-grant';
import type { ExecGrant } from './exec-grant';
import { createExecTickets } from './exec-tickets';

type TicketDeps = Parameters<typeof createReadTicketHolder>[0];

type AuditDeps = Parameters<typeof buildAuditedBackend>[0];

interface SocketGrant extends ExecGrant {
  readonly ended: AbortSignal;
}

export interface CommandDeps {
  readonly imps: ExecBackend &
    TicketDeps['imps'] &
    Readonly<{
      events: AuditDeps['events'];
      sendToAgent: Parameters<typeof createFileApi>[0]['sendToAgent'];
    }>;
  readonly readImpByID: (id: string) => Promise<ImpRecord | undefined>;
  readonly requireLive: (principal: Readonly<Principal>) => Promise<void>;
  readonly tokens: TicketDeps['tokens'];
  readonly audit: Pick<ApiAudit, 'record'>;
  readonly revocations: Pick<Revocations, 'isRevoked' | 'readSignal'>;
  readonly now: () => number;
}

export function createCommands(deps: Readonly<CommandDeps>) {
  const tickets = createExecTickets({
    now: deps.now,
    isLive: (principal) => isCallerLive(deps.revocations, principal),
    readCurrent: createReadTicketHolder(deps),
  });

  const files = createFileApi(deps.imps);

  const readFileTarget = async (reference: string, call: Call): Promise<ImpTarget> => {
    const imp = await deps.readImpByID(call.impID);

    if (imp === undefined) {
      throw buildNotFoundError('imp', reference);
    }

    return {
      kind: 'resolved',
      imp,
      caller: call.caller.principal,
      checkHeld: (live, current) => {
        requireImpChange(live, {
          current: toImpAttributes(current),
          becomes: null,
          reference,
          scope: 'exec',
        });
      },
    };
  };

  const procedures = {
    exec: {
      ticket: async (_input, call) => {
        await deps.requireLive(call.caller.principal);

        return {
          ...tickets.issue(call.impID, call.caller.principal),
          impId: call.impID,
        };
      },
    },
    files: {
      write: async (input, call) => {
        const target = await readFileTarget(input.name, call);

        return files.writeFile(target, input.path, input.content);
      },
      remove: async (input, call) => {
        const target = await readFileTarget(input.name, call);

        return files.removeFile(target, input.path);
      },
    },
  } satisfies Handlers<'commands'>;

  const sockets = new Set<() => void>();

  let stopping = false;

  const disconnect = () => {
    for (const restart of sockets) {
      restart();
    }
  };

  const close = () => {
    stopping = true;

    disconnect();

    return Promise.resolve();
  };

  const readSocketGrant = async (
    ticket: string | null,
    internal: Caller | null,
    findCaller: () => Promise<Caller | null>,
  ): Promise<SocketGrant | null> => {
    if (ticket === null) {
      const caller = internal === null ? await findCaller() : null;

      return caller === null ? null : { ...caller, impId: null };
    }

    const holder = await tickets.redeem(ticket);

    if (holder === null) {
      return null;
    }

    const signals = holder.principal.revokedBy
      .map(deps.revocations.readSignal)
      .filter((signal) => signal !== null);

    return { ...holder, ended: AbortSignal.any(signals) };
  };

  const route: UpgradeRoute = {
    path: EXEC_PATH,
    on: ['api'],
    answersWithin: { hours: 24 },
    disconnect,
    upgrade: async (request, from, findCaller) => {
      const ticket = new URL(request.url).searchParams.get(EXEC_TICKET_PARAM);

      const grant = await readSocketGrant(ticket, from.inProcess, findCaller);

      if (grant === null) {
        return null;
      }

      return (peer) => {
        if (stopping) {
          peer.close(EXEC_CLOSE_RESTARTING, 'impd is restarting');

          return null;
        }

        const ended = grant.ended;

        const revoke = () => {
          closeSocket(1008, 'the token was removed');
        };

        const restart = () => {
          closeSocket(EXEC_CLOSE_RESTARTING, 'impd is restarting');
        };

        const closeSocket = (code: number, reason: string) => {
          forget();

          peer.close(code, reason);
        };

        const session = createExecSession(
          peer,
          buildAuditedBackend({
            backend: buildGrantedBackend(deps.imps, grant, deps),
            audit: deps.audit,
            readImp: deps.imps.readImpRecord,
            actor: grant.principal,
            caller: grant.principal,
            events: deps.imps.events,
            now: deps.now,
          }),
        );

        const forget = () => {
          if (sockets.delete(restart)) {
            ended.removeEventListener('abort', revoke);
            session.handleClose();
          }
        };

        sockets.add(restart);
        ended.addEventListener('abort', revoke, { once: true });

        if (ended.aborted) {
          revoke();

          return null;
        }

        return {
          receive: (frame) => {
            const message = typeof frame === 'string' ? parseControl(frame) : frame;

            session.handleMessage(message);
          },
          drain: session.handleDrain,
          close: forget,
        };
      };
    },
  };

  return {
    name: 'commands',
    procedures,
    routes: [route],
    open: () => Promise.resolve(close),
  } as const;
}

function parseControl(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
