import { lstatSync, mkdirSync } from 'node:fs';
import { createOwnedFile } from '../../files/write-regular-file';
import type { SnapshotPaths } from '../../storage/build-imp-paths';
import type { ImpVmPaths } from '../../storage/vm-paths';
import type { CreateFirecrackerClient } from './firecracker-client';
import { createMarks } from './setup-vm';
import { buildServedFilePath, readHandlerState } from './start-uffd-handler';
import type { MemoryBase } from './types';
import { writeSnapshotBase } from './write-snapshot-base';

interface MemoryBaseDeps {
  readonly createClient: CreateFirecrackerClient;
  readonly procRoot: string;
}

interface MemoryBasePlan {
  readonly paths: ImpVmPaths;
  readonly target: SnapshotPaths;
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
  createOwnedFile(`${target.vmstate}.new`, owner);
  createOwnedFile(`${target.memFile}.new`, owner);

  const base = await writeSnapshotBase(
    deps.createClient(paths.apiSocket),
    {
      memFile: paths.memFile,
      servedFile:
        handler.state === 'alive' ? buildServedFilePath(handler.pid, deps.procRoot) : null,
    },
    `${target.memFile}.new`,
  );

  if (base.step !== null) {
    timer.setMark(base.step);
  }

  return { snapshotType: base.type, timings: timer.marks };
}
