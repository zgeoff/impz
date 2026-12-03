import type { ArtifactRepository, BlobDescriptor } from './types';

export async function putBlobIfMissing(
  repository: ArtifactRepository,
  blob: BlobDescriptor,
  open: () => ReadableStream<Uint8Array>,
): Promise<void> {
  const isStored = await repository.hasBlob(blob);

  if (!isStored) {
    await repository.putBlob(blob, open());
  }
}
