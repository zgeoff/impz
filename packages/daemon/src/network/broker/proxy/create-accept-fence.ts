import { createConnection } from 'node:net';

export interface AcceptFence {
  // called with each connection the server accepts, so a fence in flight sees its own
  readonly noteAccepted: (
    remoteAddress: string | undefined,
    remotePort: number | undefined,
  ) => void;

  // Returns once the server has accepted the connection that this call opens, and so every
  // connection that waited in its accept queue before: the queue is first in, first out. Fails
  // when the signal aborts first.
  readonly flush: (port: number, signal: AbortSignal) => Promise<void>;
}

export function createAcceptFence(): AcceptFence {
  // the loopback endpoints (address and port) of connections accepted while a flush runs, which
  // cover a connection that the server accepts before its client says it is connected; a guest's
  // connection from another address may use the same port, so the port alone is no match
  const accepted = new Set<string>();
  const waiting = new Map<string, () => void>();

  let running = 0;

  return {
    noteAccepted: (remoteAddress, remotePort) => {
      if (running === 0 || remoteAddress === undefined || remotePort === undefined) {
        return;
      }

      const key = buildEndpointKey(remoteAddress, remotePort);
      const resolve = waiting.get(key);

      if (resolve === undefined) {
        accepted.add(key);

        return;
      }

      waiting.delete(key);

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
        const localAddress = marker.localAddress;
        const localPort = marker.localPort;

        if (localAddress === undefined || localPort === undefined) {
          arrived.resolve();

          return;
        }

        const key = buildEndpointKey(localAddress, localPort);

        if (accepted.has(key)) {
          arrived.resolve();

          return;
        }

        waiting.set(key, arrived.resolve);
      });

      try {
        await arrived.promise;
      } finally {
        signal.removeEventListener('abort', abort);
        marker.destroy();

        if (marker.localAddress !== undefined && marker.localPort !== undefined) {
          const key = buildEndpointKey(marker.localAddress, marker.localPort);

          waiting.delete(key);
          accepted.delete(key);
        }

        running -= 1;

        if (running === 0) {
          accepted.clear();
        }
      }
    },
  };
}

function buildEndpointKey(address: string, port: number): string {
  return `${address}:${String(port)}`;
}
