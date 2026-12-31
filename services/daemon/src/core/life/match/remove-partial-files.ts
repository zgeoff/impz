import { rmSync } from 'node:fs';
import { snapshotTypeFile } from '../../../vm/runtime/snapshot-type-file';
import type { ImpPaths } from '../../../vm/storage/build-imp-paths';

// Removes the files that a cut write of an imp's snapshot left half done.
export function removePartialFiles(
  paths: Pick<ImpPaths, 'memTouched' | 'snapshotDir' | 'vmIdentity'>,
): void {
  for (const path of [paths.memTouched, paths.vmIdentity]) {
    rmSync(`${path}.new`, { force: true });
  }

  snapshotTypeFile.remove(paths);
}
