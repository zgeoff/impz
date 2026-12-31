import invariant from 'tiny-invariant';
import { createEndWatchedStream } from '../../../platform/process/create-end-watched-stream';

// the most a peer's answer may hold: a JSON reply, or the index of a set, which stays far under it
export const MAX_PEER_ANSWER_BYTES = 16 * 1024 * 1024;

// The body's bytes, or null once it holds more than the limit; the rest of a longer body is never
// read.
export async function readBoundedAnswer(
  response: Response,
  limitBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (response.body === null) {
    return new Uint8Array(0);
  }

  const body =
    signal === undefined
      ? response.body
      : createEndWatchedStream(response.body, { stop: { signal }, highWaterMark: 0 });

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let held = 0;

  for (;;) {
    const read = await reader.read();

    if (read.done) {
      return Buffer.concat(chunks);
    }

    const chunk: unknown = read.value;

    invariant(chunk instanceof Uint8Array, 'an answer body streams bytes');

    held += chunk.length;

    if (held > limitBytes) {
      await reader.cancel();

      return null;
    }

    chunks.push(chunk);
  }
}
