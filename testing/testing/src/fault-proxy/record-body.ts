import type { PendingRecord } from './types';

// the body unchanged, with each chunk's text added to the record as it passes
export function recordBody(
  body: ReadableStream<Uint8Array> | null,
  record: PendingRecord,
): ReadableStream<Uint8Array> | null {
  if (body === null) {
    return null;
  }

  const decoder = new TextDecoder();

  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform: (chunk, controller) => {
        record.body += decoder.decode(chunk, { stream: true });

        controller.enqueue(chunk);
      },
      flush: () => {
        record.body += decoder.decode();
      },
    }),
  );
}
