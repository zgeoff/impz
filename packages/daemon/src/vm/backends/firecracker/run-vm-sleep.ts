import { lstatSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { runCommand } from '../../../platform/process/run-command';
import { writeToDisk } from '../../../platform/process/write-file-durably';
import { createOwnedFile } from '../../files/write-regular-file';
import { VmSurvivedError } from '../../imps-contract/vm-survived-error';
import type { SnapshotPaths } from '../../storage/build-imp-paths';
import type { ImpVmPaths } from '../../storage/vm-paths';
import type { ImpCgroup } from './cpu-cgroups';
import { setupSnapshotFile } from './create-jails';
import type { CreateFirecrackerClient } from './firecracker-client';
import { createMarks } from './setup-vm';
import { buildServedFilePath, readHandlerState } from './start-uffd-handler';
import { writeSnapshotBase } from './write-snapshot-base';

export interface VmSleepDeps {
  readonly createClient: CreateFirecrackerClient;
  readonly procRoot: string;

  // the VM is gone when this resolves true
  readonly stopVmNow: (pid: number, paths: ImpVmPaths) => Promise<boolean>;
}

export interface VmSleepPlan {
  readonly pid: number;
  readonly paths: ImpVmPaths;
  readonly cgroup: ImpCgroup | null;
  readonly target: SnapshotPaths;
}

export async function runVmSleep(
  deps: Readonly<VmSleepDeps>,
  plan: Readonly<VmSleepPlan>,
): Promise<Readonly<Record<string, number>>> {
  const createClient = deps.createClient;
  const procRoot = deps.procRoot;
  const stopVmNow = deps.stopVmNow;
  const pid = plan.pid;
  const paths = plan.paths;
  const cgroup = plan.cgroup;
  const target = plan.target;
  const timer = createMarks();
  const setMark = timer.setMark;
  const api = createClient(paths.apiSocket);
  const files = { snapshotPath: `${target.vmstate}.new`, memFilePath: `${target.memFile}.new` };
  const owner = lstatSync(paths.disk);
  const handler = readHandlerState(paths, procRoot);

  // with no handler, the snapshot's untouched pages would read as zeros
  if (handler.state === 'gone') {
    throw new Error('its page handler is gone, so its memory cannot be read');
  }

  mkdirSync(target.snapshotDir, { recursive: true });
  createOwnedFile(files.snapshotPath, owner);
  createOwnedFile(files.memFilePath, owner);
  cgroup?.liftLimit();

  const base = await writeSnapshotBase(
    api,
    {
      memFile: paths.memFile,
      servedFile: handler.state === 'alive' ? buildServedFilePath(handler.pid, procRoot) : null,
    },
    files.memFilePath,
  );

  if (base.step !== null) {
    setMark(base.step);
  }

  const type = base.type;

  // a pause that times out may still land: resume or kill either way
  try {
    await api.pause();

    setMark('pause');

    await api.createSnapshot(files, type);
  } catch (error) {
    rmSync(files.snapshotPath, { force: true });
    rmSync(files.memFilePath, { force: true });

    // a snapshot that failed late may have cleared the dirty page log: with
    // no file to copy, the next sleep takes a Full; the VM keeps its mapping
    rmSync(paths.memFile, { force: true });

    try {
      await api.resume();

      cgroup?.applyLimit();
    } catch {
      await stopVmNow(pid, paths);
    }

    throw error;
  }

  setMark('snapshot');

  if (!(await stopVmNow(pid, paths))) {
    throw new VmSurvivedError(pid);
  }

  setMark('kill');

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
