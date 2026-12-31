import { EXEC_CLOSE_RESTARTING, EXEC_PATH, EXEC_TICKET_PARAM } from '@impz/api';
import type { Caller, Handlers, UpgradeRoute } from '../../api/types';
import { createExecSession } from './create-exec-session';
import { createExecTickets } from './create-exec-tickets';
import { createFileApi } from './create-file-api';
import { nameMissingImp } from './name-missing-imp';
import { openForClient } from './open-for-client';
import type { CommandDeps, ExecGrant } from './types';

export function createCommands(deps: CommandDeps) {
  const tickets = createExecTickets({ nowMs: deps.nowMs, secrets: deps.tickets });
  const files = createFileApi(deps);

  const procedures = {
    exec: {
      ticket: async (input, call) => {
        const refused = await deps.checkStoredImp(call.impID, call.by);

        return refused === null
          ? { ...tickets.issue(call.impID, call.caller), impId: call.impID }
          : nameMissingImp(refused, input.name);
      },
    },
    files: {
      write: (input, call) => files.writeFile(input, call),
      remove: (input, call) => files.removeFile(input, call),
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

      const grant: ExecGrant | null =
        ticket === null
          ? await readBearerGrant(from.inProcess, findCaller)
          : tickets.redeem(ticket);

      if (grant === null) {
        return null;
      }

      return (peer) => {
        if (stopping) {
          peer.close(EXEC_CLOSE_RESTARTING, 'impd is restarting');

          return null;
        }

        const ended = grant.caller.ended;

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

        const session = createExecSession(peer, {
          open: (opening) => openForClient(deps, grant, opening),
          channels: deps.channels,
        });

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

async function readBearerGrant(
  internal: Caller | null,
  findCaller: () => Promise<Caller | null>,
): Promise<ExecGrant | null> {
  const caller = internal === null ? await findCaller() : null;

  return caller === null ? null : { caller, impID: null };
}

function parseControl(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
