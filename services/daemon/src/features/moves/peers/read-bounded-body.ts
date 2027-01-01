import invariant from 'tiny-invariant';
import { createEndWatchedStream } from './create-end-watched-stream';

// The body's bytes, or null once it holds more than the limit; the rest of a longer body is never
// read.
export async function readBoundedBody(
  message: Readonly<Pick<Request | Response, 'body'>>,
  limitBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (message.body === null) {
    return new Uint8Array(0);
  }

  const body =
    signal === undefined
      ? message.body
      : createEndWatchedStream(message.body, { stop: { signal }, highWaterMark: 0 });

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let held = 0;

  for (;;) {
    const read = await reader.read();

    if (read.done) {
      return Buffer.concat(chunks);
    }

    const chunk: unknown = read.value;

    invariant(chunk instanceof Uint8Array, 'a body streams bytes');

    held += chunk.length;

    if (held > limitBytes) {
      await reader.cancel();

      return null;
    }

    chunks.push(chunk);
  }
}
