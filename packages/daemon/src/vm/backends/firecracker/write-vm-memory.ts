import { rmSync } from 'node:fs';
import type { SnapshotPaths } from '../../storage/build-imp-paths';
import type { ImpVmPaths } from '../../storage/vm-paths';
import type { CreateFirecrackerClient, SnapshotType } from './firecracker-client';

interface VmMemoryPlan {
  readonly paths: ImpVmPaths;
  readonly target: SnapshotPaths;
  readonly snapshotType: SnapshotType;
}

// Has Firecracker snapshot a paused VM into the files that copyMemoryBase made. A failed snapshot
// removes them and leaves the target as it was.
export async function writeVmMemory(
  createClient: CreateFirecrackerClient,
  plan: Readonly<VmMemoryPlan>,
): Promise<void> {
  const paths = plan.paths;
  const target = plan.target;
  const files = { snapshotPath: `${target.vmstate}.new`, memFilePath: `${target.memFile}.new` };

  try {
    await createClient(paths.apiSocket).createSnapshot(files, plan.snapshotType);
  } catch (error) {
    rmSync(files.snapshotPath, { force: true });
    rmSync(files.memFilePath, { force: true });

    // a snapshot that failed late may have cleared the dirty page log: with
    // no file to copy, the next sleep takes a Full; the VM keeps its mapping
    rmSync(paths.memFile, { force: true });
    throw error;
  }
}
