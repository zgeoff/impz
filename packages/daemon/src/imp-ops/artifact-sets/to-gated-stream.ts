import { buildStreamGate } from './build-stream-gate';
import type { BlobDescriptor } from './types';

// The body through a gate: it ends with the held bytes once they pass, or errors, and an error
// cancels the body, so its sender stops.
export function toGatedStream(
  blob: Readonly<BlobDescriptor>,
  body: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  const gate = buildStreamGate(blob);
  const chunks = body[Symbol.asyncIterator]();

  const pullGated = async (controller: ReadableStreamDefaultController<Uint8Array>) => {
    for (;;) {
      const next = await chunks.next();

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
        await chunks.return?.();

        throw error;
      }
    },
    cancel: async () => {
      await chunks.return?.();
    },
  });
}
