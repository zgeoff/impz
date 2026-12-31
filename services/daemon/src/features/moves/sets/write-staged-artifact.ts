import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { ArtifactKind } from '../../../core/files/artifacts/types';
import type { StorageBackend } from '../../../vm/storage/storage-backend';
import type { PartName } from '../../../vm/storage/types';
import { ArtifactSetError } from './artifact-set-error';
import { collectPartFiles } from './collect-part-files';
import type { RoomWrite } from './make-room-counter';
import type { ArtifactRepository } from './types';
import { writeBlobFile } from './write-blob-file';

interface StagedItem {
  readonly id: string;
  readonly config: {
    readonly kind: ArtifactKind;
    readonly parts: readonly PartName[];
  };
  readonly layers: readonly {
    readonly mediaType: string;
    readonly digest: string;
    readonly size: number;
  }[];
}

interface Staging {
  readonly signal: AbortSignal;
  readonly repository: ArtifactRepository;

  // called with each write's file and place before it lands; a throw refuses the fetch
  readonly countWrite: (write: Readonly<RoomWrite>) => void;
}

// Writes the files of one fetched artifact at its staging key, and answers what they take on disk.
export async function writeStagedArtifact(
  storage: Pick<StorageBackend, 'writeArtifactTree'>,
  key: string,
  item: Readonly<StagedItem>,
  staging: Readonly<Staging>,
): Promise<number> {
  const files = collectPartFiles(item.id, item.config.kind, item.config.parts);
  let allocatedBytes = 0;

  await storage.writeArtifactTree(key, async (directory) => {
    for (const [at, file] of files.entries()) {
      const layer = item.layers[at];

      if (layer === undefined) {
        throw new ArtifactSetError('SET_INVALID', `artifact ${item.id} lacks a layer`);
      }

      const blob = { mediaType: layer.mediaType, digest: layer.digest, sizeBytes: layer.size };

      const body = await staging.repository.openBlob(blob, staging.signal);

      // The memory and the disk are mostly zeros. A vmstate file is small and dense, and a delta
      // holds only the data its checkpoint changed.
      const part = item.config.parts[at];

      await writeBlobFile(join(directory, file), blob, body, {
        signal: staging.signal,
        isSparse: part === 'disk' || part === 'mem',
        onWrite: (offset, length) => {
          staging.countWrite({ file: `${key}/${file}`, offset, length });
        },
      });

      allocatedBytes += statSync(join(directory, file)).blocks * 512;
    }
  });

  return allocatedBytes;
}
