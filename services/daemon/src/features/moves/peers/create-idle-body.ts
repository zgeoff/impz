import type { StartTimer } from '../../../platform/process/start-timer';

interface IdleBodyOptions {
  readonly delayMs: number;
  readonly startTimer: StartTimer;
  readonly buildError: () => Error;

  // ends the request that feeds the body, so a stalled connection closes
  readonly abort: (error: Error) => void;
}

// Passes the body on one chunk per pull, and fails it when a read takes longer than the delay. The
// timer runs only while a read waits, so a slow consumer never trips it, and no chunk is held past
// the one in flight.
export function createIdleBody(
  source: ReadableStream<Uint8Array>,
  options: Readonly<IdleBodyOptions>,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();

  return new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      const expired = Promise.withResolvers<never>();

      const cancelTimer = options.startTimer(() => {
        const error = options.buildError();

        options.abort(error);
        expired.reject(error);
      }, options.delayMs);

      try {
        const next = await Promise.race([reader.read(), expired.promise]);

        if (next.done) {
          controller.close();
        } else {
          controller.enqueue(next.value);
        }
      } finally {
        cancelTimer();
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
}
