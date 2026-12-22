import { ignoreRejection } from '@zgeoff/std';
import type { StartTimer } from '../../platform/process/start-timer';

// The first bytes of the datagram that a drain sends the resolver, then a token only that drain
// knows.
const MARKER_PREFIX = 'imp-drain:';

interface TrackedSocket {
  readonly remoteAddress: string;
  readonly terminate: () => void;
}

export interface MarkerSenders {
  // returns false when the socket did not take the datagram
  readonly sendDatagram: (text: string) => boolean;

  // opens a connection, writes the text on it, and returns what closes it
  readonly sendConnection: (text: string) => Promise<() => void>;
}

export interface SourceDrain {
  readonly isRetiring: (address: string) => boolean;

  // keeps the work that serves a query from the address, so a drain waits for it
  readonly trackWork: (address: string, work: Promise<unknown>) => void;

  // returns what to call when the socket closes
  readonly trackSocket: (socket: TrackedSocket) => () => void;

  // true when the bytes of a datagram are a drain's marker
  readonly settleMarker: (data: Uint8Array) => boolean;

  // Takes the next bytes of a connection from the host, which may split a marker; true once the
  // bytes so far are a drain's marker.
  readonly settleStream: (connection: object, data: Uint8Array) => boolean;

  // Refuses every query from the address, then returns once nothing from before the call is left:
  // each socket of the address is cut, the drain's datagram and connection have been read, and the
  // work for the address has ended. Fails past the limit, and the address stays refused.
  readonly drain: (address: string) => Promise<void>;
}

export interface SourceDrainOptions {
  readonly startTimer: StartTimer;

  // a drain whose markers or work take longer fails, so a retry starts a new one
  readonly timeoutMs: number;
}

export function createSourceDrain(
  markers: MarkerSenders,
  options: Readonly<SourceDrainOptions>,
): SourceDrain {
  const retiring = new Set<string>();
  const sockets = new Set<TrackedSocket>();
  const work = new Map<string, Set<Promise<unknown>>>();
  const waiting = new Map<string, () => void>();
  const partial = new WeakMap<object, string>();

  const waitFor = (key: string): Promise<void> => {
    const reached = Promise.withResolvers<void>();

    waiting.set(key, reached.resolve);

    return reached.promise;
  };

  // a guest's bytes that only look like a marker are a query that fails to parse
  const hasSettledText = (text: string): boolean => {
    const resolve = waiting.get(text);

    if (resolve === undefined) {
      return false;
    }

    waiting.delete(text);

    resolve();

    return true;
  };

  return {
    isRetiring: (address) => retiring.has(address),

    trackWork: (address, running) => {
      const held = work.get(address) ?? new Set<Promise<unknown>>();

      held.add(running);
      work.set(address, held);

      ignoreRejection(
        (async () => {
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
        })(),
        "the query's own caller reports its failure",
      );
    },

    trackSocket: (socket) => {
      sockets.add(socket);

      return () => {
        sockets.delete(socket);
      };
    },

    settleMarker: (data) => hasSettledText(new TextDecoder().decode(data)),

    settleStream: (connection, data) => {
      const text = (partial.get(connection) ?? '') + new TextDecoder().decode(data);

      if (hasSettledText(text)) {
        partial.delete(connection);

        return true;
      }

      // the start of a marker that a drain waits for: more of it comes
      if ([...waiting.keys()].some((marker) => marker.startsWith(text))) {
        partial.set(connection, text);
      } else {
        partial.delete(connection);
      }

      return false;
    },

    drain: async (address) => {
      const token = Bun.randomUUIDv7();
      const datagram = `${MARKER_PREFIX}datagram:${token}`;
      const connection = `${MARKER_PREFIX}connection:${token}`;

      retiring.add(address);

      for (const socket of sockets) {
        if (socket.remoteAddress === address) {
          socket.terminate();
        }
      }

      const expired = Promise.withResolvers<never>();

      const stopTimer = options.startTimer(() => {
        expired.reject(new Error(`the resolver drain of ${address} took over its limit`));
      }, options.timeoutMs);

      const closers: (() => void)[] = [];

      try {
        const datagramRead = waitFor(datagram);
        const connectionRead = waitFor(connection);

        if (!markers.sendDatagram(datagram)) {
          throw new Error(`the resolver could not send its drain datagram for ${address}`);
        }

        const settled = async (): Promise<void> => {
          const closer = await markers.sendConnection(connection);

          closers.push(closer);

          await Promise.all([datagramRead, connectionRead]);

          const pending: Promise<unknown>[] = [...(work.get(address) ?? [])];

          await Promise.allSettled(pending);
        };

        await Promise.race([settled(), expired.promise]);

        retiring.delete(address);
      } finally {
        stopTimer();

        for (const close of closers) {
          close();
        }

        waiting.delete(datagram);
        waiting.delete(connection);
      }
    },
  };
}
