// The stream of a body that calls `onEnd` when the body ends normally, before it closes. A body
// that the reader cancels, or that fails, never calls it, and a failure of `onEnd` fails the
// stream, so the reader cannot take an end that went unrecorded for a complete read.
export function createEndWatchedStream(
  body: ReadableStream<Uint8Array>,
  onEnd: () => Promise<void>,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();

  return new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      const chunk = await reader.read();

      if (chunk.done) {
        await onEnd();

        controller.close();

        return;
      }

      controller.enqueue(chunk.value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
}
