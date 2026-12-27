import type { OciIndex } from '../../features/moves/sets/types';
import type { ArtifactRepository, BlobDescriptor } from '../../imp-ops/artifact-sets/types';

// An in-memory registry. It keeps each blob's bytes by digest and each index by name, and checks
// nothing on a put, as a registry that trusts its writer would.
export function createMemoryArtifactRepository() {
  const blobs = new Map<string, Uint8Array>();
  const indexes = new Map<string, OciIndex>();

  const puts: string[] = [];

  const repository: ArtifactRepository = {
    kind: 'registry',

    hasBlob: (blob) => Promise.resolve(blobs.has(blob.digest)),

    putBlob: async (blob: BlobDescriptor, body) => {
      puts.push(blob.digest);

      const bytes = await new Response(body).arrayBuffer();

      blobs.set(blob.digest, new Uint8Array(bytes));
    },

    openBlob: (blob) => {
      const bytes = blobs.get(blob.digest);

      return bytes === undefined
        ? Promise.reject(new Error(`the repository has no blob ${blob.digest}`))
        : Promise.resolve(new Response(bytes).body ?? new ReadableStream());
    },

    putIndex: (name, index) => {
      indexes.set(name, index);

      return Promise.resolve();
    },

    readIndex: (name) => Promise.resolve(indexes.get(name)),
  };

  return {
    repository,

    // the digests that were put, in order
    readPuts: (): readonly string[] => [...puts],

    readBlobDigests: (): string[] => [...blobs.keys()].toSorted(),

    readBlobText: (digest: string): string => Buffer.from(blobs.get(digest) ?? []).toString('utf8'),

    corruptBlob: (digest: string): void => {
      blobs.set(digest, new TextEncoder().encode('corrupt'));
    },

    removeBlob: (digest: string): void => {
      blobs.delete(digest);
    },
  };
}
