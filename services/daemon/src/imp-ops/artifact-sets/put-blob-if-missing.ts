import type { ArtifactRepository, BlobDescriptor } from './types';

export async function putBlobIfMissing(
  repository: ArtifactRepository,
  blob: BlobDescriptor,
  open: () => ReadableStream<Uint8Array>,
  signal: AbortSignal,
): Promise<void> {
  const isStored = await repository.hasBlob(blob, signal);

  if (!isStored) {
    await repository.putBlob(blob, open(), signal);
  }
}
