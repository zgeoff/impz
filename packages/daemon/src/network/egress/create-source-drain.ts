// The first bytes of the datagram that a drain sends the resolver, then a token only that drain
// knows.
const MARKER_PREFIX = 'imp-drain:';

interface TrackedSocket {
  readonly remoteAddress: string;
  readonly terminate: () => void;
}

export interface MarkerSenders {
  readonly sendDatagram: (text: string) => void;

  // opens a connection, writes the text on it, and returns what closes it
  readonly sendConnection: (text: string) => Promise<() => void>;
}

export interface SourceDrain {
  readonly isRetiring: (address: string) => boolean;

  // keeps the work that serves a query from the address, so a drain waits for it
  readonly trackWork: (address: string, work: Promise<unknown>) => void;

  // returns what to call when the socket closes
  readonly trackSocket: (socket: TrackedSocket) => () => void;

  // true when the bytes, from a datagram or a connection, are a drain's marker
  readonly settleMarker: (data: Uint8Array) => boolean;

  // Refuses every query from the address, then returns once nothing from before the call is left:
  // each socket of the address is cut, a datagram and a connection that the drain sends have been
  // read, which every queued query precedes, and the work for the address has ended.
  readonly drain: (address: string) => Promise<void>;
}

export function createSourceDrain(markers: MarkerSenders): SourceDrain {
  const retiring = new Set<string>();
  const sockets = new Set<TrackedSocket>();
  const work = new Map<string, Set<Promise<unknown>>>();
  const waiting = new Map<string, () => void>();

  const waitFor = (key: string): Promise<void> => {
    const reached = Promise.withResolvers<void>();

    waiting.set(key, reached.resolve);

    return reached.promise;
  };

  return {
    isRetiring: (address) => retiring.has(address),

    trackWork: (address, running) => {
      const held = work.get(address) ?? new Set<Promise<unknown>>();

      held.add(running);
      work.set(address, held);

      void (async () => {
        try {
          await running;
        } catch {
          // the query's own caller reports its failure
        } finally {
          held.delete(running);

          if (held.size === 0) {
            work.delete(address);
          }
        }
      })();
    },

    trackSocket: (socket) => {
      sockets.add(socket);

      return () => {
        sockets.delete(socket);
      };
    },

    settleMarker: (data) => {
      const text = new TextDecoder().decode(data);

      // a guest's bytes that only look like a marker are a query that fails to parse
      const resolve = waiting.get(text);

      if (resolve === undefined) {
        return false;
      }

      waiting.delete(text);

      resolve();

      return true;
    },

    drain: async (address) => {
      const token = Bun.randomUUIDv7();
      const datagram = `${MARKER_PREFIX}datagram:${token}`;
      const connection = `${MARKER_PREFIX}connection:${token}`;

      retiring.add(address);

      try {
        for (const socket of sockets) {
          if (socket.remoteAddress === address) {
            socket.terminate();
          }
        }

        const datagramRead = waitFor(datagram);
        const connectionRead = waitFor(connection);

        markers.sendDatagram(datagram);

        const close = await markers.sendConnection(connection);

        try {
          await Promise.all([datagramRead, connectionRead]);
        } finally {
          close();
        }

        await Promise.allSettled(work.get(address) ?? []);
      } finally {
        retiring.delete(address);
        waiting.delete(datagram);
        waiting.delete(connection);
      }
    },
  };
}
