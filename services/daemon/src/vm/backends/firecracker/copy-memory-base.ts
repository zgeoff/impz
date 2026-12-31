import { lstatSync, mkdirSync } from 'node:fs';
import { createMarks } from '../../../platform/process/create-marks';
import { createOwnedFile } from '../../files/write-regular-file';
import type { SnapshotPaths } from '../../storage/build-imp-paths';
import type { ImpVmPaths } from '../../storage/vm-paths';
import type { CreateFirecrackerClient } from './firecracker-client';
import { readHandlerState } from './start-uffd-handler';
import type { MemoryBase } from './types';
import { writeSnapshotBase } from './write-snapshot-base';

interface MemoryBaseDeps {
  readonly createClient: CreateFirecrackerClient;
  readonly procRoot: string;
}

interface MemoryBasePlan {
  readonly paths: ImpVmPaths;
  readonly target: SnapshotPaths;

  // see SnapshotBases
  readonly cloneBase: (() => Promise<void>) | null;
}

// Makes the files that the snapshot of a VM goes into, and copies into them the base that its diff
// builds on. The guest keeps running, because it never writes into the file it maps.
export async function copyMemoryBase(
  deps: Readonly<MemoryBaseDeps>,
  plan: Readonly<MemoryBasePlan>,
): Promise<MemoryBase> {
  const paths = plan.paths;
  const target = plan.target;
  const timer = createMarks();
  const owner = lstatSync(paths.disk);
  const handler = readHandlerState(paths, deps.procRoot);

  mkdirSync(target.snapshotDir, { recursive: true });
  createOwnedFile(target.vmstate, owner);
  createOwnedFile(target.memFile, owner);

  const base = await writeSnapshotBase(deps.createClient(paths.apiSocket), {
    isHandlerServing: handler.state === 'alive',
    cloneBase: plan.cloneBase,
  });

  if (base.step !== null) {
    timer.setMark(base.step);
  }

  return { snapshotType: base.type, timings: timer.marks };
}
