import { startRealTimer } from './start-real-timer';

// Resolves after the given time, and rejects with the signal's reason when the signal aborts first.
export function waitAbortably(durationMs: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);

      return;
    }

    const onAbort = () => {
      cancel();
      reject(signal.reason);
    };

    const cancel = startRealTimer(() => {
      signal.removeEventListener('abort', onAbort);

      resolve();
    }, durationMs);

    signal.addEventListener('abort', onAbort, { once: true });
  });
}
