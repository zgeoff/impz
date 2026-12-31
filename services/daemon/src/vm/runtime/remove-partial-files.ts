import { rmSync } from 'node:fs';
import { buildWatchdogSlot } from '../storage/build-imp-paths';
import type { ImpPaths } from '../storage/build-imp-paths';
import { snapshotTypeFile } from './snapshot-type-file';

// Removes the files that a cut write of an imp's snapshot left half done.
export function removePartialFiles(
  paths: Pick<ImpPaths, 'directory' | 'memTouched' | 'snapshotDir' | 'vmIdentity'>,
): void {
  const slot = buildWatchdogSlot(paths.directory);

  for (const path of [paths.memTouched, paths.vmIdentity, slot.memTouched]) {
    rmSync(`${path}.new`, { force: true });
  }

  for (const directory of [paths.snapshotDir, slot.snapshotDir]) {
    rmSync(snapshotTypeFile.buildPath({ snapshotDir: directory }), { force: true });
  }
}
