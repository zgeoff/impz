import { TUNNEL_CLOSE_RESTARTING, TUNNEL_PATH } from '@impz/api';
import { ignoreRejection } from '@zgeoff/std';
import type { RouteSocket, SocketRoute } from '../../api/types';
import { createTunnelAccess } from './create-tunnel-access';
import { buildTunnelOwner, createReverseForwards } from './reverse-forwards';
import { createTunnelLimits, createTunnelSession } from './tunnel-session';
import type { TunnelDeps } from './types';

export function createTunnels(deps: TunnelDeps) {
  const channels = deps.channels;
  const openTunnel = createTunnelAccess(deps);
  const limits = createTunnelLimits(channels);
  const forwards = createReverseForwards(channels);

  const sockets = new Set<Pick<RouteSocket, 'close'>>();

  let stopping = false;

  const route: SocketRoute = {
    path: TUNNEL_PATH,
    on: ['api'],
    requiresCaller: true,
    answersWithin: { hours: 24 },
    accept: (socket, caller) => {
      if (stopping) {
        socket.close(TUNNEL_CLOSE_RESTARTING, 'impd is restarting');

        return null;
      }

      const lifetime = new AbortController();

      const revoke = () => {
        socket.close(1008, 'the token was removed');
      };

      if (caller.ended.aborted) {
        revoke();

        return null;
      }

      const session = createTunnelSession(
        channels,
        {
          sendText: (text) => {
            ignoreRejection(socket.send(text), 'A failed send closes the socket.');
          },
          sendBinary: socket.send,
          close: socket.close,
        },
        { ...openTunnel(caller, lifetime.signal), owner: buildTunnelOwner(caller.principal) },
        { limits, forwards },
      );

      sockets.add(socket);
      caller.ended.addEventListener('abort', revoke, { once: true });

      return {
        receive: (frame) => {
          const message = typeof frame === 'string' ? parseControl(frame) : frame;

          session.handleMessage(message);
        },
        close: () => {
          sockets.delete(socket);
          caller.ended.removeEventListener('abort', revoke);
          lifetime.abort();
          session.handleClose();
        },
      };
    },
  };

  const close = () => {
    stopping = true;

    for (const socket of sockets) {
      socket.close(TUNNEL_CLOSE_RESTARTING, 'impd is restarting');
    }

    return Promise.resolve();
  };

  return { name: 'tunnels', routes: [route], open: () => Promise.resolve(close) } as const;
}

function parseControl(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
