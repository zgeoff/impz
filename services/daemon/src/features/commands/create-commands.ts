import { EXEC_CLOSE_RESTARTING, EXEC_PATH, EXEC_TICKET_PARAM } from '@impz/api';
import type { Call, Caller, Handlers, UpgradeRoute } from '../../api/types';
import type { Principal } from '../../platform/caller/types';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import type { LiveCredential } from '../../platform/db/types';
import type { ApiAudit } from '../../services/access/audit/api-audit';
import type { Revocations } from '../../services/access/auth/revocations';
import type { OpenProgram } from '../../vm/guest-channels/types';
import { buildAuditedBackend } from './build-audited-backend';
import { buildCommandStreams } from './build-command-streams';
import { createExecSession } from './create-exec-session';
import { createFileApi } from './create-file-api';
import { createReadTicketHolder } from './create-read-ticket-holder';
import { buildGrantedBackend } from './exec-grant';
import type { CommandAccess } from './exec-grant';
import { createExecTickets } from './exec-tickets';

type TicketDeps = Parameters<typeof createReadTicketHolder>[0];

type AuditDeps = Parameters<typeof buildAuditedBackend>[0];

export interface CommandDeps {
  readonly openProgram: OpenProgram;
  readonly access: CommandAccess;
  readonly canExec: TicketDeps['canExec'];
  readonly isLive: (principal: Readonly<Principal>) => boolean;
  readonly checkFileAccess: (live: LiveCredential, imp: ImpRecord, reference: string) => void;
  readonly files: Parameters<typeof createFileApi>[0];
  readonly imps: TicketDeps['imps'] &
    Readonly<{
      events: AuditDeps['events'];
    }>;
  readonly requireLive: (principal: Readonly<Principal>) => Promise<void>;
  readonly tokens: TicketDeps['tokens'];
  readonly audit: Pick<ApiAudit, 'record'>;
  readonly recordOpen: AuditDeps['recordOpen'];
  readonly revocations: Pick<Revocations, 'readSignal'>;
  readonly now: () => number;
}

export function createCommands(deps: Readonly<CommandDeps>) {
  const readTicketHolder = createReadTicketHolder(deps);

  const tickets = createExecTickets({
    now: deps.now,
    isLive: deps.isLive,
    readCurrent: async (holder) => {
      const signals = holder.principal.revokedBy
        .map(deps.revocations.readSignal)
        .filter((signal) => signal !== null);

      const ended = AbortSignal.any(signals);

      const current = await readTicketHolder(holder);

      return current === null ? null : { ...current, ended };
    },
  });

  const files = createFileApi(deps.files);
  const streams = buildCommandStreams(deps.openProgram);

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
      write: (input, call) => {
        const target = buildFileTarget(input.name, call, deps.checkFileAccess);

        return files.writeFile(target, input.path, input.content);
      },
      remove: (input, call) => {
        const target = buildFileTarget(input.name, call, deps.checkFileAccess);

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

  const route: UpgradeRoute = {
    path: EXEC_PATH,
    on: ['api'],
    answersWithin: { hours: 24 },
    disconnect,
    upgrade: async (request, from, findCaller) => {
      const ticket = new URL(request.url).searchParams.get(EXEC_TICKET_PARAM);

      const grant =
        ticket === null
          ? await readBearerGrant(from.inProcess, findCaller)
          : await tickets.redeem(ticket);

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
            backend: buildGrantedBackend(streams, grant, deps),
            audit: deps.audit,
            recordOpen: deps.recordOpen,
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

function buildFileTarget(
  reference: string,
  call: Call,
  check: CommandDeps['checkFileAccess'],
): ImpTarget {
  return {
    kind: 'resolved',
    imp: call.imp,
    reference,
    caller: call.caller.principal,
    checkHeld: (live, current) => {
      check(live, current, reference);
    },
  };
}

async function readBearerGrant(internal: Caller | null, findCaller: () => Promise<Caller | null>) {
  const caller = internal === null ? await findCaller() : null;

  return caller === null ? null : { ...caller, impId: null };
}

function parseControl(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
