import { buildStreamGate } from './build-stream-gate';
import type { BlobDescriptor } from './types';

// The body through a gate: it ends with the held bytes once they pass, or errors.
export function toGatedStream(
  blob: Readonly<BlobDescriptor>,
  body: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  const gate = buildStreamGate(blob);
  const chunks = body[Symbol.asyncIterator]();

  return new ReadableStream<Uint8Array>({
    pull: async (controller) => {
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
    },
    cancel: async () => {
      await chunks.return?.();
    },
  });
}
