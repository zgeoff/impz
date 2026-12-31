import { lstatSync, mkdirSync } from 'node:fs';
import { createOwnedFile } from '../../files/write-regular-file';
import type { SnapshotPaths } from '../../storage/build-imp-paths';
import type { ImpVmPaths } from '../../storage/vm-paths';
import type { CreateFirecrackerClient } from './firecracker-client';
import { readSnapshotPlan } from './read-snapshot-plan';
import { readHandlerState } from './start-uffd-handler';
import type { SnapshotPlan } from './types';

interface MemoryFilesDeps {
  readonly createClient: CreateFirecrackerClient;
  readonly procRoot: string;
}

// Makes the files that the snapshot of a VM goes into, and returns what that snapshot can be
export function createMemoryFiles(
  deps: Readonly<MemoryFilesDeps>,
  paths: ImpVmPaths,
  target: SnapshotPaths,
): Promise<SnapshotPlan> {
  const owner = lstatSync(paths.disk);
  const handler = readHandlerState(paths, deps.procRoot);

  mkdirSync(target.snapshotDir, { recursive: true });
  createOwnedFile(target.vmstate, owner);
  createOwnedFile(target.memFile, owner);

  return readSnapshotPlan(deps.createClient(paths.apiSocket), handler.state === 'alive');
}
