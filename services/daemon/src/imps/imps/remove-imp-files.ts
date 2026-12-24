import { rmSync } from 'node:fs';
import type { RemovedCheckpoint } from '../../vm/storage/storage-backend';
import type { ImpGuest, ImpVms } from './imp-context';

// On ZFS a dataset is mounted inside the imp's directory and rm -r fails on it,
// so the storage backend removes the disk first.
export async function removeImpFiles(
  context: ImpVms & ImpGuest,
  impId: string,
  checkpoints: readonly RemovedCheckpoint[],
): Promise<void> {
  const paths = context.findPaths(impId);

  context.sessionLogs.forgetImp(impId);

  await context.sessionLogs.waitForCloses(impId);
  await context.storage.removeImpDisk(impId, checkpoints);

  rmSync(paths.directory, { recursive: true, force: true });
  rmSync(paths.snapshotDir, { recursive: true, force: true });
}
