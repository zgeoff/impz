import { lstatSync, mkdirSync } from 'node:fs';
import type { SnapshotPaths, SnapshotPlan } from '../../../core/drivers/vm/types';
import { createOwnedFile } from '../../files/write-regular-file';
import type { ImpVmPaths } from '../../storage/vm-paths';
import type { CreateFirecrackerClient } from './firecracker-client';
import { readSnapshotPlan } from './read-snapshot-plan';
import { readHandlerState } from './start-uffd-handler';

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
