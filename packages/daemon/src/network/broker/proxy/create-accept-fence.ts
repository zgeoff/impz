import { createConnection } from 'node:net';

export interface AcceptFence {
  // called with each connection the server accepts, so a fence in flight sees its own
  readonly noteAccepted: (remotePort: number | undefined) => void;

  // Returns once the server has accepted the connection that this call opens, and so every
  // connection that waited in its accept queue before: the queue is first in, first out. Fails
  // when the signal aborts first.
  readonly flush: (port: number, signal: AbortSignal) => Promise<void>;
}

export function createAcceptFence(): AcceptFence {
  // the ports of loopback connections accepted while a flush runs, which cover a connection that
  // the server accepts before its client says it is connected
  const accepted = new Set<number>();
  const waiting = new Map<number, () => void>();

  let running = 0;

  return {
    noteAccepted: (remotePort) => {
      if (running === 0 || remotePort === undefined) {
        return;
      }

      const resolve = waiting.get(remotePort);

      if (resolve === undefined) {
        accepted.add(remotePort);

        return;
      }

      waiting.delete(remotePort);

      resolve();
    },

    flush: async (port, signal) => {
      running += 1;

      const marker = createConnection({ host: '127.0.0.1', port });
      const arrived = Promise.withResolvers<void>();

      const abort = () => {
        arrived.reject(
          new Error('the broker listener did not accept the drain connection in time'),
        );
      };

      signal.addEventListener('abort', abort, { once: true });

      if (signal.aborted) {
        abort();
      }

      marker.once('error', arrived.reject);

      marker.once('connect', () => {
        const localPort = marker.localPort;

        if (localPort === undefined || accepted.has(localPort)) {
          arrived.resolve();

          return;
        }

        waiting.set(localPort, arrived.resolve);
      });

      try {
        await arrived.promise;
      } finally {
        signal.removeEventListener('abort', abort);
        marker.destroy();

        if (marker.localPort !== undefined) {
          waiting.delete(marker.localPort);
          accepted.delete(marker.localPort);
        }

        running -= 1;

        if (running === 0) {
          accepted.clear();
        }
      }
    },
  };
}
