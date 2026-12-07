import { MOVE_PART_BYTES } from '../../imp-ops/moves/create-part-pipe';
import { MoveRequestError } from '../../imp-ops/moves/move-request-error';

// the part and its framing, with room above the part size
const MAX_BODY_BYTES = MOVE_PART_BYTES + 1024 * 1024;

// The body's bytes, read up to the part limit; a longer body is refused before it is held.
export async function readBoundedBody(request: Request): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = Number(request.headers.get('content-length') ?? '0');

  if (declared > MAX_BODY_BYTES) {
    throw new MoveRequestError('PAYLOAD_TOO_LARGE', 'the request body is over the part limit');
  }

  if (request.body === null) {
    return null;
  }

  const chunks: Uint8Array[] = [];
  let held = 0;

  for await (const chunk of request.body) {
    held += chunk.length;

    if (held > MAX_BODY_BYTES) {
      throw new MoveRequestError('PAYLOAD_TOO_LARGE', 'the request body is over the part limit');
    }

    chunks.push(chunk);
  }

  return Buffer.concat(chunks);
}
