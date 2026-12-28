import { TUNNEL_CLOSE_RESTARTING, TUNNEL_PATH } from '@impz/api';
import { ignoreRejection } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { RouteSocket, SocketRoute, TunnelAccess } from '../../api/types';
import type { createTunnelChannels } from './tunnel-channels';

export function createTunnels(channels: ReturnType<typeof createTunnelChannels>) {
  const limits = channels.createTunnelLimits();
  const forwards = channels.createReverseForwards();

  const sockets = new Set<RouteSocket>();

  let access: TunnelAccess | undefined;
  let stopping = false;

  const route: SocketRoute = {
    path: TUNNEL_PATH,
    on: ['api'],
    requiresCaller: true,
    answersWithin: { hours: 24 },
    accept: async (socket, _request, from) => {
      if (stopping) {
        socket.close(TUNNEL_CLOSE_RESTARTING, 'impd is restarting');

        return;
      }

      const caller = from.authenticated;

      invariant(caller && access);

      const lifetime = new AbortController();

      const revoke = () => {
        socket.close(1008, 'the token was removed');
      };

      if (caller.ended.aborted) {
        revoke();

        return;
      }

      const session = channels.createTunnelSession(
        {
          sendText: (text) => {
            ignoreRejection(socket.send(text), 'A failed send closes the socket.');
          },
          sendBinary: socket.send,
          close: socket.close,
        },
        access(caller, lifetime.signal),
        limits,
        forwards,
      );

      sockets.add(socket);
      caller.ended.addEventListener('abort', revoke, { once: true });

      try {
        for await (const frame of socket.messages) {
          const message = typeof frame === 'string' ? parseControl(frame) : frame;

          session.handleMessage(message);
        }
      } finally {
        sockets.delete(socket);
        caller.ended.removeEventListener('abort', revoke);
        lifetime.abort();
        session.handleClose();
      }
    },
  };

  const close = () => {
    stopping = true;

    for (const socket of sockets) {
      socket.close(TUNNEL_CLOSE_RESTARTING, 'impd is restarting');
    }

    return Promise.resolve();
  };

  return {
    bindAccess: (backend: TunnelAccess) => {
      access = backend;
    },
    part: { name: 'tunnels', routes: [route], open: () => Promise.resolve(close) },
  } as const;
}

function parseControl(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
