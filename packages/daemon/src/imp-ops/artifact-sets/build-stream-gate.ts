import { ArtifactSetError } from './artifact-set-error';
import type { BlobDescriptor } from './types';

// `zfs recv` commits a stream once it reads the end record, so the gate holds back this much of the
// stream's end, by the length its descriptor gives, until every byte has passed.
export const HELD_STREAM_BYTES = 1024 * 1024;

export interface StreamGate {
  // the bytes that may go on now; refuses a byte past the descriptor's length
  readonly push: (chunk: Uint8Array) => Uint8Array[];

  // the held end, once the length and the digest match; refuses the stream otherwise
  readonly finish: () => Uint8Array[];
}

// Passes a blob's body on with its last bytes held back until its length and its digest match the
// descriptor's, so a stream that fails either never reaches its reader whole.
export function buildStreamGate(blob: Readonly<BlobDescriptor>): StreamGate {
  const hasher = new Bun.CryptoHasher('sha256');

  const releasable = Math.max(0, blob.sizeBytes - HELD_STREAM_BYTES);
  const held: Uint8Array[] = [];
  const state = { received: 0, released: 0, held };

  const refuse = (detail: string): ArtifactSetError =>
    new ArtifactSetError('BLOB_CORRUPT', `${blob.digest} ${detail}`);

  return {
    push: (chunk) => {
      if (state.received + chunk.byteLength > blob.sizeBytes) {
        throw refuse(`runs past its length of ${String(blob.sizeBytes)} bytes`);
      }

      hasher.update(chunk);

      state.received += chunk.byteLength;

      state.held.push(chunk);

      const out: Uint8Array[] = [];

      while (state.released < releasable && state.held.length > 0) {
        const [first] = state.held;

        if (first === undefined) {
          break;
        }

        const take = Math.min(first.byteLength, releasable - state.released);

        out.push(first.subarray(0, take));

        state.released += take;

        if (take === first.byteLength) {
          state.held.shift();
        } else {
          state.held[0] = first.subarray(take);
        }
      }

      return out;
    },

    finish: () => {
      if (state.received !== blob.sizeBytes) {
        throw refuse(`ended at ${String(state.received)} of its ${String(blob.sizeBytes)} bytes`);
      }

      if (`sha256:${hasher.digest('hex')}` !== blob.digest) {
        throw refuse('does not match its digest');
      }

      return state.held.splice(0);
    },
  };
}
