import { toSettledResult } from '@zgeoff/std';
import type { PeerRead } from '../../features/moves/trust/types';

// The stream of a body that calls `onEnd` when the body ends normally, before it closes. A body
// that the reader cancels, or that fails, never calls it, and a failure of `onEnd` fails the
// stream, so the reader cannot take an end that went unrecorded for a complete read.
export function createEndWatchedStream(
  body: ReadableStream<Uint8Array>,
  onEnd: (() => Promise<void>) | undefined,
  trustEnd?: PeerRead,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const signal = trustEnd?.signal;
  let abort: (() => Promise<void>) | undefined;
  let isOpen = true;

  const end = () => {
    isOpen = false;

    if (abort !== undefined) {
      signal?.removeEventListener('abort', abort);
    }

    trustEnd?.end();
  };

  const cancel = (reason: unknown) => {
    end();

    return reader.cancel(reason);
  };

  return new ReadableStream<Uint8Array>({
    start: async (controller) => {
      if (signal === undefined) {
        return;
      }

      abort = async () => {
        controller.error(signal.reason);

        await toSettledResult(cancel(signal.reason));
      };

      if (signal.aborted) {
        await abort();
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

        await onEnd?.();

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
  });
}
