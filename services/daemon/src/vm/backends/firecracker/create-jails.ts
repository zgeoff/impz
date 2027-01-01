import {
  chmodSync,
  closeSync,
  existsSync,
  lchownSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmSync,
  statSync,
  truncateSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { getErrorMessage } from '@impz/shared';
import { buildNetnsPath } from '../../../core/drivers/network/constants';
import { VmSurvivedError } from '../../../core/drivers/vm/vm-survived-error';
import type { CommandRunner } from '../../../platform/process/command-runner';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { IMPD_USER } from '../../../platform/process/impd-user';
import { parseMounts, readMounts as readHostMounts } from '../../../platform/process/read-mounts';
import { listPids, readStatFields } from '../../../platform/process/read-stat-fields';
import { writeRegularFile } from '../../files/write-regular-file';
import { GROUP_RUN_FILE, UFFD_RUN_FILES } from '../../storage/vm-paths';
import type { ImpVmPaths, VmPaths } from '../../storage/vm-paths';
import { probeProcessOfUid, stopProcessOfUid } from './read-process-uid';

export interface JailUser {
  readonly uid: number;
  readonly gid: number;
}

// An empty file that the jail holds at `path`, sized like `sizeFrom`, which a snapshot's drive path
// opens before its drive is patched to the real one
export interface ScratchFile {
  readonly path: string;
  readonly sizeFrom: string;
}

interface JailPlan {
  readonly impId: string;
  readonly user: JailUser;
  readonly paths: ImpVmPaths;
  readonly readOnlyFiles: readonly string[];
  readonly scratchFiles?: readonly ScratchFile[];
  readonly isDiskLate?: boolean;

  // the name of the namespace that the jailer joins
  readonly netns?: string | null;
}

export type RunPaths = Pick<
  VmPaths,
  'runDir' | 'apiSocket' | 'vsockSocket' | 'logFile' | 'pidFile'
>;

interface BuildJailPlan {
  readonly id: string;
  readonly user: JailUser;
  readonly workDir: string;
  readonly paths: RunPaths;
  readonly readOnlyFiles: readonly string[];
  readonly scratchFiles: readonly ScratchFile[];
  readonly netns?: string | null;
}

export interface Jails {
  readonly prepare: (plan: Readonly<JailPlan>) => Promise<readonly string[]>;
  readonly prepareBuild: (plan: Readonly<BuildJailPlan>) => Promise<readonly string[]>;
  readonly setupDiskOwner: (paths: ImpVmPaths, user: Readonly<JailUser>) => void;
  readonly release: (impId: string) => Promise<void>;
  readonly sweepRunDir: (paths: ImpVmPaths) => Promise<void>;
  readonly remove: (impId: string) => Promise<void>;
  readonly removeOrphans: (impIds: ReadonlySet<string>) => Promise<string[]>;

  // a stray entry in run/ means a compromised VM: the seal throws without
  // deleting anything while the VM runs, and the caller must kill the VM
  readonly seal: (paths: RunPaths, pid: number) => void;

  readonly removeUffdDevice: (id: string) => void;
}

interface ChrootPlan {
  readonly id: string;
  readonly user: JailUser;
  readonly dirs: readonly string[];
  readonly readOnlyFiles: readonly string[];
  readonly scratchFiles: readonly ScratchFile[];
  readonly netns: string | null;
  readonly apiSocket: string;
  readonly setupFiles: () => void;
}

export interface JailDeps {
  readonly jailerBin: string;

  // an absolute path, because the jailer copies it into each chroot
  readonly firecrackerBin: string;
  readonly chrootBase: string;
  readonly run: CommandRunner;
  readonly readMounts?: () => string;
  readonly killCgroup?: (impId: string) => void;
  readonly listUidPids?: (uid: number) => readonly number[];
  readonly killUidPid?: (pid: number, uid: number) => void;
  readonly isPidExiting?: (pid: number) => boolean;
  readonly readRootOwner?: (root: string) => number | undefined;
  readonly wait?: (durationMs: number) => Promise<void>;
}

const KILL_WAIT_MS = 20;
const KILL_TRIES = 50;

// A killed Firecracker frees its guest's memory before it leaves /proc, and
// keeps the jail uid while it does: seconds for a guest of many GiB.
const EXIT_TRIES = 3000;

export function createJails(deps: Readonly<JailDeps>): Jails {
  const execName = basename(deps.firecrackerBin);
  const getJailDir = (impId: string): string => join(deps.chrootBase, execName, impId);
  const getRoot = (impId: string): string => join(getJailDir(impId), 'root');
  const readMounts = deps.readMounts ?? readHostMounts;
  const listUidPids = deps.listUidPids ?? listProcessesOfUid;
  const killUidPid = deps.killUidPid ?? stopProcessOfUid;
  const isPidExiting = deps.isPidExiting ?? probeProcessExiting;
  const readRootOwner = deps.readRootOwner ?? readOwnerUid;
  const wait = deps.wait ?? Bun.sleep;

  // Nothing of the jail's uid may outlive its Firecracker: root deletes,
  // unmounts and chowns in the jail next, and the uid goes to the next imp.
  const stopJailProcesses = async (impId: string, uid: number): Promise<void> => {
    if (uid === IMPD_USER.uid) {
      return;
    }

    deps.killCgroup?.(impId);

    for (let attempt = 1; ; attempt += 1) {
      const pids = listUidPids(uid);
      const [survivor] = pids;

      if (survivor === undefined) {
        return;
      }

      const tries = pids.every((pid) => isPidExiting(pid)) ? EXIT_TRIES : KILL_TRIES;

      if (attempt > tries) {
        throw new VmSurvivedError(
          survivor,
          `jail ${impId}: uid ${String(uid)} still runs processes`,
        );
      }

      for (const pid of pids) {
        killUidPid(pid, uid);
      }

      await wait(KILL_WAIT_MS);
    }
  };

  const runMount = async (argv: readonly string[]): Promise<void> => {
    const result = await deps.run(argv);

    if (result.exitCode !== 0) {
      throw new Error(`${argv.join(' ')}: ${result.stderr.trim()}`);
    }
  };

  const removeMounts = async (impId: string): Promise<void> => {
    const owner = readRootOwner(getRoot(impId));

    if (owner !== undefined) {
      await stopJailProcesses(impId, owner);
    }

    const mounted = listMountsUnder(readMounts(), getRoot(impId)).toReversed();

    for (const target of mounted) {
      const result = await deps.run(['umount', target]);

      if (result.exitCode !== 0) {
        await runMount(['umount', '--lazy', target]);
      }
    }
  };

  const remove = async (impId: string): Promise<void> => {
    await removeMounts(impId);

    // a mount left in the jail can keep the imp's disk busy, so its caller must keep what names
    // the jail and try again
    const left = listMountsUnder(readMounts(), getRoot(impId));

    if (left.length > 0) {
      throw new Error(`jail ${impId} still has ${String(left.length)} mounts after its unmount`);
    }

    rmSync(getJailDir(impId), { recursive: true, force: true });
  };

  // `=recursive` sets nosuid and nodev on every submount and keeps their other
  // flags, such as ro; it needs mount_setattr, from util-linux 2.39
  const setupDirBind = async (source: string, target: string): Promise<void> => {
    mkdirSync(target, { recursive: true });

    await runMount(['mount', '--rbind', '-o', 'nosuid=recursive,nodev=recursive', source, target]);
  };

  const setupReadOnlyBind = async (source: string, target: string): Promise<void> => {
    mkdirSync(dirname(target), { recursive: true });
    closeSync(openSync(target, 'a'));

    await runMount(['mount', '--bind', source, target]);
    await runMount(['mount', '-o', 'remount,bind,ro,nosuid,nodev', target]);
  };

  const setupChroot = async (chroot: Readonly<ChrootPlan>): Promise<readonly string[]> => {
    const root = getRoot(chroot.id);

    await stopJailProcesses(chroot.id, chroot.user.uid);
    await removeMounts(chroot.id);

    // a recursive delete crosses into bind mounts and would reach the imp's
    // own files
    if (listMountsUnder(readMounts(), root).length > 0) {
      throw new Error(`jail ${chroot.id}: ${root} still has mounts`);
    }

    chroot.setupFiles();

    // the last VM owned the chroot and may have left symlinks in it, so a
    // fresh chroot keeps the mkdir and mounts below from following them
    rmSync(getJailDir(chroot.id), { recursive: true, force: true });
    mkdirSync(root, { recursive: true });

    // a private mount of its own, so mount propagation carries no bind below
    // it out to the host or in from it
    await runMount(['mount', '--bind', root, root]);
    await runMount(['mount', '--make-private', root]);

    for (const directory of chroot.dirs) {
      await setupDirBind(directory, join(root, directory));
    }

    for (const file of chroot.readOnlyFiles) {
      await setupReadOnlyBind(file, join(root, file));
    }

    for (const file of chroot.scratchFiles) {
      if (chroot.dirs.some((directory) => file.path.startsWith(`${directory}/`))) {
        throw new Error(`jail ${chroot.id}: ${file.path} is inside a bound directory`);
      }

      setupScratchFile(file.sizeFrom, join(root, file.path), chroot.user);
    }

    await runMount(['mount', '--make-rprivate', root]);

    return buildJailerCommand({
      jailerBin: deps.jailerBin,
      firecrackerBin: deps.firecrackerBin,
      chrootBase: deps.chrootBase,
      impId: chroot.id,
      user: chroot.user,
      apiSocket: chroot.apiSocket,
      netnsPath: chroot.netns === null ? null : buildNetnsPath(chroot.netns),
    });
  };

  return {
    prepare: (plan) =>
      setupChroot({
        id: plan.impId,
        user: plan.user,
        dirs: listBoundDirs(plan.paths),
        readOnlyFiles: plan.readOnlyFiles,
        scratchFiles: plan.scratchFiles ?? [],
        netns: plan.netns ?? null,
        apiSocket: plan.paths.apiSocket,
        setupFiles: () => {
          setupOwnership(plan.paths, plan.user, plan.isDiskLate ?? false);
        },
      }),
    prepareBuild: (plan) =>
      setupChroot({
        id: plan.id,
        user: plan.user,
        dirs: [plan.workDir],
        readOnlyFiles: plan.readOnlyFiles,
        scratchFiles: plan.scratchFiles,
        netns: plan.netns ?? null,
        apiSocket: plan.paths.apiSocket,
        setupFiles: () => {
          setupImpdRunDir(plan.paths);
          lchownSync(plan.paths.runDir, plan.user.uid, plan.user.gid);
        },
      }),
    setupDiskOwner: (paths, user) => {
      requireRegularFile(paths.disk);
      lchownSync(paths.disk, user.uid, user.gid);
    },
    release: removeMounts,
    sweepRunDir: async (paths) => {
      // the jail's processes stop before the recursive delete, which one still
      // running could race
      await removeMounts(paths.impId);

      setupImpdRunDir(paths);
    },
    remove,
    removeOrphans: async (impIds) => {
      const base = join(deps.chrootBase, execName);
      const ids = existsSync(base) ? readdirSync(base) : [];
      const orphans = ids.filter((impId) => !impIds.has(impId));
      const removed: string[] = [];

      for (const impId of orphans) {
        try {
          await remove(impId);

          removed.push(impId);
        } catch (error) {
          getImpdLogger('jail').warning('jail {impId}: {error}', {
            impId,
            error: getErrorMessage(error),
          });
        }
      }

      return removed;
    },
    seal: (paths, pid) => {
      // the chown comes first, so the VM cannot add to run/ while it is read
      setupImpdDir(paths.runDir);

      const planted = readdirSync(paths.runDir).filter(
        (name) => !probeSealedEntry(paths, join(paths.runDir, name)),
      );

      if (planted.length > 0) {
        throw new Error(
          `${paths.runDir}: the VM left ${planted.join(', ')} there; a VM that writes there is compromised`,
        );
      }

      writeRegularFile(paths.pidFile, `${String(pid)}\n`);
    },

    // The jailer makes the node wherever the host kernel has the device. A
    // snapshot load opens it, and no guest code needs it.
    removeUffdDevice: (id) => {
      rmSync(join(getRoot(id), 'dev', 'userfaultfd'), { force: true });
    },
  };
}

function listProcessesOfUid(uid: number): number[] {
  return listPids().filter((pid) => probeProcessOfUid(pid, uid));
}

// the kernel's PF_EXITING, which a task sets as it starts to exit
const PF_EXITING = 0x4;

// /proc/<pid>/stat holds the task's flags in its 9th field.
function probeProcessExiting(pid: number): boolean {
  const fields = readStatFields(pid);

  if (fields === null) {
    return true;
  }

  const [state] = fields;
  const flags = Number(fields[6]);

  return state === 'Z' || state === 'X' || (flags & PF_EXITING) !== 0;
}

function readOwnerUid(path: string): number | undefined {
  return lstatSync(path, { throwIfNoEntry: false })?.uid;
}

// The placeholder takes the host file's size, because the snapshot recorded
// that size for the drive.
function setupScratchFile(source: string, target: string, user: Readonly<JailUser>): void {
  mkdirSync(dirname(target), { recursive: true });
  closeSync(openSync(target, 'wx', 0o600));
  truncateSync(target, statSync(source).size);
  lchownSync(target, user.uid, user.gid);
}

interface JailerCommand {
  readonly jailerBin: string;
  readonly firecrackerBin: string;
  readonly chrootBase: string;
  readonly impId: string;
  readonly user: JailUser;
  readonly apiSocket: string;
  readonly netnsPath?: string | null;
}

/* @internal */
export function buildJailerCommand(command: Readonly<JailerCommand>): readonly string[] {
  // impd places the VM in its cgroup itself, so the jailer gets no --cgroup.
  return [
    command.jailerBin,
    '--id',
    command.impId,
    '--exec-file',
    command.firecrackerBin,
    '--uid',
    String(command.user.uid),
    '--gid',
    String(command.user.gid),
    '--chroot-base-dir',
    command.chrootBase,
    ...(command.netnsPath === undefined || command.netnsPath === null
      ? []
      : ['--netns', command.netnsPath]),
    '--',
    '--api-sock',
    command.apiSocket,
  ];
}

/* @internal */
export function listBoundDirs(paths: Readonly<ImpVmPaths>): readonly string[] {
  const isInside = paths.snapshotDir.startsWith(`${paths.directory}/`);

  return isInside ? [paths.directory] : [paths.directory, paths.snapshotDir];
}

/* @internal */
export function listMountsUnder(mounts: string, root: string): string[] {
  return parseMounts(mounts)
    .map((mount) => mount.target)
    .filter((target) => target === root || target.startsWith(`${root}/`))
    .toSorted((left, right) => left.split('/').length - right.split('/').length);
}

// Directories stay impd's, so the VM can write into a file but never replace
// one with a symlink or a FIFO that impd then opens as root.
function setupOwnership(
  paths: Readonly<ImpVmPaths>,
  user: Readonly<JailUser>,
  isDiskLate: boolean,
): void {
  setupImpdRunDir(paths);
  lchownSync(paths.runDir, user.uid, user.gid);
  setupImpdDir(paths.snapshotDir);

  for (const file of [paths.vmstate, paths.memFile]) {
    if (existsSync(file)) {
      requireRegularFile(file);
    }
  }

  if (!isDiskLate) {
    requireRegularFile(paths.disk);
    lchownSync(paths.disk, user.uid, user.gid);
  }

  for (const file of [paths.vmstate, paths.memFile]) {
    if (existsSync(file)) {
      setupSnapshotFile(file, user.gid);
    }
  }
}

// Call only once nothing of the jail's uid runs, because the delete recurses
// into whatever the VM left.
function setupImpdRunDir(paths: Readonly<RunPaths>): void {
  setupImpdDir(paths.runDir);

  for (const name of readdirSync(paths.runDir)) {
    const path = join(paths.runDir, name);

    if (!probeSealedEntry(paths, path)) {
      rmSync(path, { recursive: true, force: true });
    }
  }
}

function setupImpdDir(directory: string): void {
  setupRealDir(directory);
  lchownSync(directory, IMPD_USER.uid, IMPD_USER.gid);
  chmodSync(directory, 0o755);
}

export function setupTemplateFile(file: string): void {
  const entry = lstatSync(file);

  if (!entry.isFile() || entry.nlink !== 1) {
    throw new Error(`${file} is not a regular file with one name`);
  }

  lchownSync(file, IMPD_USER.uid, IMPD_USER.gid);
  chmodSync(file, 0o644);
}

export function setupSnapshotFile(file: string, gid: number): void {
  lchownSync(file, IMPD_USER.uid, gid);
  chmodSync(file, 0o640);
}

function setupRealDir(directory: string): void {
  const found = lstatSync(directory, { throwIfNoEntry: false });

  if (found !== undefined && !found.isDirectory()) {
    rmSync(directory, { force: true });
  }

  mkdirSync(directory, { recursive: true });
}

function probeSealedEntry(paths: Readonly<RunPaths>, path: string): boolean {
  const entry = lstatSync(path);
  const uffdSocket = join(paths.runDir, UFFD_RUN_FILES.socket);
  const uffdPidFile = join(paths.runDir, UFFD_RUN_FILES.pidFile);
  const uffdStatsFile = join(paths.runDir, UFFD_RUN_FILES.statsFile);
  const uffdTouchedFile = join(paths.runDir, UFFD_RUN_FILES.touchedFile);
  const groupFile = join(paths.runDir, GROUP_RUN_FILE);

  if (path === paths.apiSocket || path === paths.vsockSocket || path === uffdSocket) {
    return entry.isSocket();
  }

  return (
    (path === paths.logFile ||
      path === paths.pidFile ||
      path === uffdPidFile ||
      path === uffdStatsFile ||
      path === uffdTouchedFile ||
      path === groupFile) &&
    entry.isFile() &&
    entry.uid === IMPD_USER.uid &&
    entry.nlink === 1
  );
}

function requireRegularFile(file: string): void {
  if (!lstatSync(file).isFile()) {
    throw new Error(`${file} is not a regular file`);
  }
}
