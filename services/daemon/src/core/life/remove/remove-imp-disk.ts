import { rmSync } from 'node:fs';
import type { ImpQueries } from '../../../platform/db/open-database';
import type { DiskRemovalCalls } from './types';

// Removes the disk, the folders and the checkpoints of an imp that has no VM
export async function removeImpDisk(calls: DiskRemovalCalls, id: string): Promise<void> {
  const checkpoints = await readCheckpointDisks(calls.db, id);

  const paths = calls.findPaths(id);

  // On ZFS a dataset is mounted inside the imp's directory and rm -r fails on it, so the storage
  // backend removes the disk first.
  await calls.storage.removeImpDisk(id, checkpoints);

  rmSync(paths.directory, { recursive: true, force: true });
  rmSync(paths.snapshotDir, { recursive: true, force: true });

  calls.priorityNames.delete(id);
}

// The checkpoints of the imp, each with whether anything but the imp holds its files
async function readCheckpointDisks(db: ImpQueries, impId: string) {
  const records = await db
    .selectFrom('artifacts')
    .select(['artifacts.id', 'artifacts.storage_key'])
    .select((eb) =>
      eb
        .exists(
          eb
            .selectFrom('file_holds')
            .select('holder')
            .whereRef('artifact_id', '=', 'artifacts.id')
            .where('holder', '!=', `imp:${impId}`),
        )
        .as('isKept'),
    )
    .where('kind', '=', 'checkpoint')
    .where('origin_imp_id', '=', impId)
    .where('state', '=', 'ready')
    .execute();

  return records.map((record) => ({
    id: record.id,
    key: record.storage_key,
    isPinned: Boolean(record.isKept),
  }));
}
