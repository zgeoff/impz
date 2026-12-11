import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildStreamGate } from './build-stream-gate';
import type { BlobDescriptor } from './types';

// The body through a gate: it ends with the held bytes once they pass, or errors, and an error or a
// cancel cancels the body at once, even while a read of it is pending, so its sender stops.
export function toGatedStream(
  blob: Readonly<BlobDescriptor>,
  body: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  const gate = buildStreamGate(blob);
  const reader = body.getReader();
  const state = { isCancelled: false };

  const pullGated = async (controller: ReadableStreamDefaultController<Uint8Array>) => {
    for (;;) {
      const next = await reader.read();

      // a cancel ends the pending read, and the body never reached its end
      if (state.isCancelled) {
        return;
      }

      const out = next.done === true ? gate.finish() : gate.push(next.value);

      for (const chunk of out) {
        controller.enqueue(chunk);
      }

      if (next.done === true) {
        controller.close();

        return;
      }

      if (out.length > 0) {
        return;
      }
    }
  };

  return new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      try {
        await pullGated(controller);
      } catch (error) {
        // the gate's error says why the body stopped, whatever its cancel does
        await reader.cancel(error).catch((cancelError: unknown) => {
          getImpdLogger('artifact').warning('cancelling the body of {digest} failed: {error}', {
            digest: blob.digest,
            error: cancelError,
          });
        });

        throw error;
      }
    },
    cancel: async (reason) => {
      state.isCancelled = true;

      await reader.cancel(reason);
    },
  });
}
