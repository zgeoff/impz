import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { StorageBackend } from '../../vm/storage/storage-backend';

// A checkpoint's files in the layout of a host that has not made one since the migration: a copy
// of the imp's disk at `imps/<imp>/checkpoints/<id>/disk.ext4`.
export function seedLegacyCheckpointFiles(
  storage: Pick<StorageBackend, 'resolveImpPaths'>,
  impId: string,
  checkpointId: string,
): void {
  const paths = storage.resolveImpPaths(impId);
  const folder = join(paths.checkpointsDir, checkpointId);

  mkdirSync(folder, { recursive: true });
  copyFileSync(paths.disk, join(folder, 'disk.ext4'));
}
