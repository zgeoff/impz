import { ignoreRejection } from '@zgeoff/std';
import { createRouteMessages } from './create-route-messages';
import type { FrameSession, RequestFacts, RouteSocket, SocketRoute } from './types';

interface Output {
  readonly getBufferedAmount: () => number;
  readonly send: (data: string | Uint8Array) => number;
  readonly close: (code: number, reason: string) => void;
}

export function createRouteSessions() {
  const sessions = new Set<RouteSocket>();
  const shutdown = new AbortController();

  const accept = (
    socket: RouteSocket,
    route: SocketRoute,
    request: Request,
    from: RequestFacts,
  ): void => {
    if (shutdown.signal.aborted) {
      socket.close(1012, 'impd is restarting');

      return;
    }

    if (route.requiresCaller === true) {
      socket.close(1008, 'caller required');

      return;
    }

    sessions.add(socket);

    const run = async (): Promise<void> => {
      try {
        await route.accept(socket, request, from);

        socket.close(1000, '');
      } catch {
        socket.close(1011, 'route failed');
      }
    };

    ignoreRejection(run(), 'A failed route closes its socket.');
  };

  const open = (raw: Output, route: SocketRoute, request: Request, from: RequestFacts) => {
    let direct: FrameSession | null = null;
    const input = createRouteMessages();
    let writable = Promise.withResolvers<void>();
    const state = { ended: false, blocked: false };
    const isBlocked = () => state.blocked || raw.getBufferedAmount() >= 1024 ** 2;

    const close = (): void => {
      if (state.ended) {
        return;
      }

      state.ended = true;
      direct?.close();
      sessions.delete(socket);
      input.close();
      writable.resolve();
    };

    const socket: RouteSocket = {
      messages: input.messages,
      send: async (data) => {
        while (!state.ended && isBlocked()) {
          await writable.promise;
        }

        if (state.ended) {
          throw new Error('socket closed');
        }

        const result = raw.send(data);

        if (result === 0) {
          socket.close(1011, 'frame dropped');
          throw new Error('frame dropped');
        }

        state.blocked = result === -1;

        while (!state.ended && isBlocked()) {
          await writable.promise;
        }
      },
      close: (code, reason) => {
        if (!state.ended) {
          close();

          raw.close(code, reason);
        }
      },
    };

    if (route.requiresCaller !== true) {
      accept(socket, route, request, from);
    } else if (shutdown.signal.aborted) {
      socket.close(1012, 'impd is restarting');
    } else if (from.authenticated === undefined) {
      socket.close(1008, 'caller required');
    } else {
      sessions.add(socket);

      try {
        direct = route.accept(socket, from.authenticated);
      } catch {
        socket.close(1011, 'route failed');
      }
    }

    return {
      receive: (data: string | Uint8Array) => {
        if (state.ended) {
          return;
        }

        // Protocols that account for every frame receive it before the next one arrives.
        if (direct !== null) {
          try {
            direct.receive(data);
          } catch {
            socket.close(1011, 'route failed');
          }

          return;
        }

        if (input.isFull()) {
          socket.close(1009, 'reader too slow');

          return;
        }

        ignoreRejection(input.send(data), 'The socket cannot pause incoming frames.');
      },
      drain: () => {
        state.blocked = false;

        writable.resolve();

        writable = Promise.withResolvers<void>();
      },
      close,
    };
  };

  const closeCurrent = () => {
    for (const socket of sessions) {
      socket.close(1012, 'impd is restarting');
    }
  };

  return {
    stopping: shutdown.signal,
    closeCurrent,
    open,
    accept,
    remove: (socket: RouteSocket) => sessions.delete(socket),
    close: () => {
      shutdown.abort();

      closeCurrent();
    },
  };
}
