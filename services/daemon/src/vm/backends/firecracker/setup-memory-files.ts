import { writeToDiskAsync } from '../../../platform/process/write-to-disk-async';
import type { SnapshotPaths } from '../../storage/build-imp-paths';
import { setupSnapshotFile } from './create-jails';

export type MemoryFiles = Pick<SnapshotPaths, 'vmstate' | 'memFile'>;

// Lets the VMs of a jail group read saved memory, and leaves the files impd's. Safe to repeat.
export async function setupMemoryFiles(files: Readonly<MemoryFiles>, gid: number): Promise<void> {
  const paths = [files.vmstate, files.memFile];

  for (const path of paths) {
    setupSnapshotFile(path, gid);
  }

  await writeToDiskAsync(paths);
}
