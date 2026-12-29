import { ignoreRejection, toSettledResult } from '@zgeoff/std';

interface EndWatch {
  readonly onEnd?: () => Promise<void>;
  readonly stop?: Readonly<{ signal: AbortSignal; end?: () => void }> | undefined;
  readonly highWaterMark?: number;
}

// The stream of a body that calls `onEnd` when the body ends normally, before it closes. A body
// that the reader cancels, or that fails, never calls it, and a failure of `onEnd` fails the
// stream, so the reader cannot take an end that went unrecorded for a complete read.
export function createEndWatchedStream(
  body: ReadableStream<Uint8Array>,
  options: EndWatch,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const signal = options.stop?.signal;
  let abort: (() => void) | undefined;
  let isOpen = true;

  const end = () => {
    if (!isOpen) {
      return;
    }

    isOpen = false;

    if (abort !== undefined) {
      signal?.removeEventListener('abort', abort);
    }

    options.stop?.end?.();
  };

  const cancel = (reason: unknown) => {
    end();

    return reader.cancel(reason);
  };

  return new ReadableStream<Uint8Array>(
    {
      start: async (controller) => {
        if (signal === undefined) {
          return;
        }

        const abortRead = async () => {
          controller.error(signal.reason);

          await toSettledResult(cancel(signal.reason));
        };

        abort = () => {
          ignoreRejection(abortRead(), 'the reader receives the abort reason through the stream');
        };

        if (signal.aborted) {
          await abortRead();
        } else {
          signal.addEventListener('abort', abort, { once: true });
        }
      },
      pull: async (controller) => {
        try {
          const chunk = await reader.read();

          if (!isOpen) {
            return;
          }

          if (!chunk.done) {
            controller.enqueue(chunk.value);

            return;
          }

          await options.onEnd?.();

          if (isOpen) {
            controller.close();
          }

          end();
        } catch (error) {
          end();
          throw error;
        }
      },
      cancel,
    },
    { highWaterMark: options.highWaterMark ?? 1 },
  );
}
