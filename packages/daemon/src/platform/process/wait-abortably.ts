import { startRealTimer } from './start-real-timer';

// Resolves after the given time, and rejects with the signal's reason when the signal aborts first.
export function waitAbortably(durationMs: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(readAbortError(signal));

      return;
    }

    const onAbort = () => {
      cancel();
      reject(readAbortError(signal));
    };

    const cancel = startRealTimer(() => {
      signal.removeEventListener('abort', onAbort);

      resolve();
    }, durationMs);

    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function readAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('the wait was aborted');
}
