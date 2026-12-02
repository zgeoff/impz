import { lstatSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { runCommand } from '../../../platform/process/run-command';
import { writeToDisk } from '../../../platform/process/write-file-durably';
import { createOwnedFile } from '../../files/write-regular-file';
import type { SnapshotPaths } from '../../storage/build-imp-paths';
import type { ImpVmPaths } from '../../storage/vm-paths';
import { setupSnapshotFile } from './create-jails';
import type { CreateFirecrackerClient } from './firecracker-client';
import { createMarks } from './setup-vm';
import { buildServedFilePath, readHandlerState } from './start-uffd-handler';
import { writeSnapshotBase } from './write-snapshot-base';

export interface VmMemoryDeps {
  readonly createClient: CreateFirecrackerClient;
  readonly procRoot: string;
}

export interface VmMemoryPlan {
  readonly paths: ImpVmPaths;
  readonly target: SnapshotPaths;
}

// with no handler, the snapshot's untouched pages would read as zeros
export function requireReadableMemory(paths: ImpVmPaths, procRoot: string): void {
  if (readHandlerState(paths, procRoot).state === 'gone') {
    throw new Error('its page handler is gone, so its memory cannot be read');
  }
}

// Writes the memory of a paused VM into the target, which the VM's own mapping never touches. A
// failed snapshot leaves the target as it was.
export async function writeVmMemory(
  deps: Readonly<VmMemoryDeps>,
  plan: Readonly<VmMemoryPlan>,
): Promise<Readonly<Record<string, number>>> {
  const paths = plan.paths;
  const target = plan.target;
  const timer = createMarks();
  const setMark = timer.setMark;
  const api = deps.createClient(paths.apiSocket);
  const files = { snapshotPath: `${target.vmstate}.new`, memFilePath: `${target.memFile}.new` };
  const owner = lstatSync(paths.disk);

  requireReadableMemory(paths, deps.procRoot);

  const handler = readHandlerState(paths, deps.procRoot);

  mkdirSync(target.snapshotDir, { recursive: true });
  createOwnedFile(files.snapshotPath, owner);
  createOwnedFile(files.memFilePath, owner);

  try {
    const base = await writeSnapshotBase(
      api,
      {
        memFile: paths.memFile,
        servedFile:
          handler.state === 'alive' ? buildServedFilePath(handler.pid, deps.procRoot) : null,
      },
      files.memFilePath,
    );

    if (base.step !== null) {
      setMark(base.step);
    }

    await api.createSnapshot(files, base.type);
  } catch (error) {
    rmSync(files.snapshotPath, { force: true });
    rmSync(files.memFilePath, { force: true });

    // a snapshot that failed late may have cleared the dirty page log: with
    // no file to copy, the next sleep takes a Full; the VM keeps its mapping
    rmSync(paths.memFile, { force: true });
    throw error;
  }

  setMark('snapshot');

  for (const file of [files.snapshotPath, files.memFilePath]) {
    setupSnapshotFile(file, owner.gid);
  }

  // never write into the old mem file: a restored VM mapped it MAP_PRIVATE
  renameSync(files.snapshotPath, target.vmstate);
  renameSync(files.memFilePath, target.memFile);
  rmSync(paths.apiSocket, { force: true });
  rmSync(paths.vsockSocket, { force: true });

  // zero pages become holes: a 2 GiB file with 300 MiB in use takes 381
  // MiB; the snapshot is good without it, so a failure only costs disk
  const dug = await runCommand(['fallocate', '--dig-holes', target.memFile]);

  const digStep = dug.exitCode === 0 ? 'digHoles' : 'digHolesFailed';

  setMark(digStep);

  // the snapshot metadata written after this vouches for these files, so
  // they reach the disk first
  writeToDisk([target.vmstate, target.memFile, target.snapshotDir]);
  setMark('flush');

  return timer.marks;
}
