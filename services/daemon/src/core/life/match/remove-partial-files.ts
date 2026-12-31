import { rmSync } from 'node:fs';
import { snapshotTypeFile } from '../../../vm/runtime/snapshot-type-file';
import { buildWatchdogSlot } from '../../../vm/storage/build-imp-paths';
import type { ImpPaths } from '../../../vm/storage/build-imp-paths';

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
