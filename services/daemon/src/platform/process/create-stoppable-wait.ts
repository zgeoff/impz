import { waitAbortably } from './wait-abortably';

export interface StoppableWait {
  // Resolves after the given time, and rejects with the signal's reason when the signal aborts first.
  readonly wait: (durationMs: number, signal?: AbortSignal) => Promise<void>;

  // Ends each wait, and each later one, without settling it.
  readonly stop: () => void;
}

// Once impd stops, a wait of an operation or a request never ends, as a process exit would leave
// it: a rejection would record the operation failed, and a timer would read a closed database.
export function createStoppableWait(): StoppableWait {
  const stopping = new AbortController();

  return {
    wait: async (durationMs, signal) => {
      const ended =
        signal === undefined ? stopping.signal : AbortSignal.any([signal, stopping.signal]);

      try {
        await waitAbortably(durationMs, ended);
      } catch (error) {
        if (stopping.signal.aborted) {
          return new Promise<never>(() => {});
        }

        throw error;
      }
    },
    stop: () => {
      stopping.abort();
    },
  };
}
