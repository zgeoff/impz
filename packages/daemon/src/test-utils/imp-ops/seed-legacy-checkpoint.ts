import { copyFileSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { adoptCheckpoint } from '../../platform/db/checkpoint-record';
import type { CheckpointRecord, NewCheckpoint } from '../../platform/db/checkpoint-record';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { StorageBackend } from '../../vm/storage/storage-backend';

interface LegacyCheckpointDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'resolveImpPaths'>;
}

// A checkpoint in the layout of a host that has not made one since the migration: a copy of the
// imp's disk at `imps/<imp>/checkpoints/<id>/disk.ext4`, and the artifact row that the migration
// wrote for it, keyed `<imp>/<id>`.
export function seedLegacyCheckpoint(
  deps: Readonly<LegacyCheckpointDeps>,
  checkpoint: Readonly<NewCheckpoint>,
): Promise<CheckpointRecord> {
  const paths = deps.storage.resolveImpPaths(checkpoint.impId);
  const folder = join(paths.checkpointsDir, checkpoint.id);

  mkdirSync(folder, { recursive: true });
  copyFileSync(paths.disk, join(folder, 'disk.ext4'));

  return adoptCheckpoint(deps.db, {
    ...checkpoint,
    sizeBytes: statSync(join(folder, 'disk.ext4')).size,
  });
}
