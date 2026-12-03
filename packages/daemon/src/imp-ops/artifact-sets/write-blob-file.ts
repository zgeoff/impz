import { open } from 'node:fs/promises';
import { ArtifactSetError } from './artifact-set-error';
import type { BlobDescriptor } from './types';

// Streams a blob into a file while hashing it, and refuses a body whose size or digest differs
// from the descriptor's.
export async function writeBlobFile(
  path: string,
  blob: Readonly<BlobDescriptor>,
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): Promise<void> {
  const hasher = new Bun.CryptoHasher('sha256');

  const file = await open(path, 'w');

  let written = 0;

  try {
    for await (const chunk of body) {
      signal.throwIfAborted();

      written += chunk.byteLength;

      if (written > blob.sizeBytes) {
        break;
      }

      hasher.update(chunk);

      await file.write(chunk);
    }
  } finally {
    await file.close();
  }

  const digest = `sha256:${hasher.digest('hex')}`;

  if (written !== blob.sizeBytes || digest !== blob.digest) {
    throw new ArtifactSetError('BLOB_CORRUPT', `${blob.digest} does not match its digest`);
  }
}
