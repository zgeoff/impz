import { existsSync, lstatSync, renameSync, rmSync } from 'node:fs';
import { runCommand } from '../../../platform/process/run-command';
import { writeToDisk } from '../../../platform/process/write-file-durably';
import type { SnapshotPaths } from '../../storage/build-imp-paths';
import type { ImpVmPaths } from '../../storage/vm-paths';
import { setupSnapshotFile } from './create-jails';
import { createMarks } from './setup-vm';
import type { StepTimings } from './types';

// Puts the snapshot that writeVmMemory made in place of the target, once the VM that wrote it is
// gone. The VM's sockets go with it, so a VM that survived its stop keeps them.
export async function commitVmMemory(
  paths: ImpVmPaths,
  target: SnapshotPaths,
): Promise<StepTimings> {
  const timer = createMarks();
  const files = { snapshotPath: `${target.vmstate}.new`, memFilePath: `${target.memFile}.new` };
  const owner = lstatSync(paths.disk);

  // a rerun after a restart finds the files that the first run moved already
  const moves = [
    { from: files.snapshotPath, to: target.vmstate },
    { from: files.memFilePath, to: target.memFile },
  ].filter((move) => existsSync(move.from));

  for (const move of moves) {
    setupSnapshotFile(move.from, owner.gid);
  }

  // never write into the old mem file: a restored VM mapped it MAP_PRIVATE
  for (const move of moves) {
    renameSync(move.from, move.to);
  }

  rmSync(paths.apiSocket, { force: true });
  rmSync(paths.vsockSocket, { force: true });

  // zero pages become holes: a 2 GiB file with 300 MiB in use takes 381
  // MiB; the snapshot is good without it, so a failure only costs disk
  const dug = await runCommand(['fallocate', '--dig-holes', target.memFile]);

  const digStep = dug.exitCode === 0 ? 'digHoles' : 'digHolesFailed';

  timer.setMark(digStep);

  // the snapshot metadata written after this vouches for these files, so
  // they reach the disk first
  writeToDisk([target.vmstate, target.memFile, target.snapshotDir]);

  timer.setMark('flush');

  return timer.marks;
}
