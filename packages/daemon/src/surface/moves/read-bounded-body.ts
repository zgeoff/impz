import invariant from 'tiny-invariant';
import { MoveRequestError } from '../../imp-ops/moves/move-request-error';

// a peer call's body is a small JSON input, far below this
export const MAX_PEER_BODY_BYTES = 5 * 1024 * 1024;

// The body's bytes, read up to the body limit; a longer body is refused before it is held.
export async function readBoundedBody(request: Request): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = Number(request.headers.get('content-length') ?? '0');

  if (declared > MAX_PEER_BODY_BYTES) {
    throw new MoveRequestError('PAYLOAD_TOO_LARGE', 'the request body is over the body limit');
  }

  if (request.body === null) {
    return null;
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let held = 0;

  for (;;) {
    const read = await reader.read();

    if (read.done) {
      return Buffer.concat(chunks);
    }

    const chunk: unknown = read.value;

    invariant(chunk instanceof Uint8Array, 'a request body streams bytes');

    held += chunk.length;

    if (held > MAX_PEER_BODY_BYTES) {
      await reader.cancel();

      throw new MoveRequestError('PAYLOAD_TOO_LARGE', 'the request body is over the body limit');
    }

    chunks.push(chunk);
  }
}
