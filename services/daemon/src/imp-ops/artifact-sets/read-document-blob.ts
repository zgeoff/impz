import { MAX_DOCUMENT_BYTES } from '../../features/moves/sets/constants';
import { toSha256Digest } from '../../features/moves/sets/to-sha256-digest';
import { ArtifactSetError } from './artifact-set-error';
import type { ArtifactRepository, BlobDescriptor } from './types';

// Reads a manifest or a config whole and checks its size and its digest.
export async function readDocumentBlob(
  repository: ArtifactRepository,
  blob: Readonly<BlobDescriptor>,
  signal: AbortSignal,
): Promise<string> {
  if (blob.sizeBytes > MAX_DOCUMENT_BYTES) {
    throw new ArtifactSetError(
      'SET_INVALID',
      `${blob.digest} is ${String(blob.sizeBytes)} bytes, over the ${String(MAX_DOCUMENT_BYTES)} byte limit of a document`,
    );
  }

  const body = await repository.openBlob(blob, signal);

  const chunks: Uint8Array[] = [];
  let total = 0;

  for await (const chunk of body) {
    total += chunk.byteLength;

    if (total > blob.sizeBytes) {
      break;
    }

    chunks.push(chunk);
  }

  const bytes = Buffer.concat(chunks);

  if (total !== blob.sizeBytes || toSha256Digest(bytes) !== blob.digest) {
    throw new ArtifactSetError('BLOB_CORRUPT', `${blob.digest} does not match its digest`);
  }

  return bytes.toString('utf8');
}
