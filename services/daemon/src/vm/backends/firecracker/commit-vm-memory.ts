import { lstatSync, rmSync } from 'node:fs';
import type { CommandRunner } from '../../../platform/process/command-runner';
import { writeToDiskAsync } from '../../../platform/process/write-to-disk-async';
import type { SnapshotPaths } from '../../storage/build-imp-paths';
import type { ImpVmPaths } from '../../storage/vm-paths';
import { setupSnapshotFile } from './create-jails';
import { createMarks } from './setup-vm';
import type { StepTimings } from './types';

// Finishes the snapshot that writeVmMemory made, once the VM that wrote it is gone. The VM's sockets go with it, so a VM that survived its stop keeps them.
export async function commitVmMemory(
  paths: ImpVmPaths,
  target: SnapshotPaths,
  run: CommandRunner,
): Promise<StepTimings> {
  const marks = await finishVmMemory(paths, target, run);

  rmSync(paths.apiSocket, { force: true });
  rmSync(paths.vsockSocket, { force: true });

  return marks;
}

// The part of the commit that leaves the VM alone, for a snapshot of a VM that goes on running.
// The group is the jail's of the imp that restores the files, which is the VM's own unless
// `gid` names another.
export async function finishVmMemory(
  paths: ImpVmPaths,
  target: SnapshotPaths,
  run: CommandRunner,
  gid?: number,
): Promise<StepTimings> {
  const timer = createMarks();
  const owner = lstatSync(paths.disk);

  // a rerun after a restart sets the files up again, which changes nothing
  for (const file of [target.vmstate, target.memFile]) {
    setupSnapshotFile(file, gid ?? owner.gid);
  }

  // zero pages become holes: a 2 GiB file with 300 MiB in use takes 381
  // MiB; the snapshot is good without it, so a failure only costs disk
  const dug = await run(['fallocate', '--dig-holes', target.memFile]);

  const digStep = dug.exitCode === 0 ? 'digHoles' : 'digHolesFailed';

  timer.setMark(digStep);

  // the snapshot metadata written after this vouches for these files, so
  // they reach the disk first
  await writeToDiskAsync([target.vmstate, target.memFile, target.snapshotDir]);

  timer.setMark('flush');

  return timer.marks;
}
