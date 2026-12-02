import { closeSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { basename } from 'node:path';
import type { Clock } from '@zgeoff/std';
import { systemClock } from '@zgeoff/std';
import { IMPD_USER } from '../../../platform/process/impd-user';
import { listPids, readStatFields, stopPid } from '../../../platform/process/read-stat-fields';
import { readRegularFile, setupLogFile, writeRegularFile } from '../../files/write-regular-file';
import type { VmPaths } from '../../storage/vm-paths';
import type { GroupLaunch } from './create-group-launch';
import { readProcessCgroup, readProcessUid } from './read-process-uid';

// a jailed process cannot change its uid or its cgroup, so ownership rests
// on those two alone
export interface VmOwner {
  readonly uid: number | null;
  readonly cgroup: string | null;
}

export interface FoundVm {
  readonly pid: number;
  readonly apiSocket: string;
  readonly owner: VmOwner;
}

export function isImpVm(owner: VmOwner, impId: string, jailUid: number | null): boolean {
  return (
    owner.uid === IMPD_USER.uid ||
    (jailUid !== null && owner.uid === jailUid) ||
    owner.cgroup === `/imps/${impId}`
  );
}

const SOCKET_WAIT_MS = 3000;

export function buildSpawnArgv(
  command: readonly string[],
  cgroupProcs: string | null,
  mergeWrapper: string | null,
): string[] {
  // The KSM merge flag survives the jailer's setuid and exec, so `mergeWrapper` runs outside the
  // chroot, which needs no copy of it.
  const wrapped = mergeWrapper === null ? command : [mergeWrapper, ...command];

  if (cgroupProcs === null) {
    return ['setsid', ...wrapped];
  }

  return ['sh', '-c', 'echo $$ > "$1" && shift && exec setsid "$@"', 'sh', cgroupProcs, ...wrapped];
}

interface SpawnedProcess {
  readonly pid: number;
  readonly exitCode: number | null;
  readonly unref: () => void;
}

interface SpawnOptions {
  readonly stdin: 'ignore';
  readonly stdout: number;
  readonly stderr: number;
}

export interface FirecrackerLaunch {
  readonly mergeWrapper?: string | null;
  readonly group?: GroupLaunch | null;
  readonly spawn?: (argv: string[], options: SpawnOptions) => SpawnedProcess;
}

export async function startFirecracker(
  command: readonly string[],
  paths: Readonly<Pick<VmPaths, 'apiSocket' | 'vsockSocket' | 'logFile' | 'pidFile'>>,
  cgroupProcs: string | null = null,
  launch: Readonly<FirecrackerLaunch> = {},
) {
  const group = launch.group ?? null;
  const mergeWrapper = launch.mergeWrapper ?? null;

  rmSync(paths.apiSocket, { force: true });
  rmSync(paths.vsockSocket, { force: true });

  const log = setupLogFile(paths.logFile);
  const argv = buildSpawnArgv(command, cgroupProcs, mergeWrapper);

  group?.begin();

  const child = (launch.spawn ?? Bun.spawn)(argv, {
    stdin: 'ignore',
    stdout: log,
    stderr: log,
  });

  closeSync(log);

  child.unref();

  try {
    writeRegularFile(paths.pidFile, `${String(child.pid)}\n`);
    group?.setVmm(child.pid);
  } catch (error) {
    stopPid(child.pid);
    throw error;
  }

  const deadline = Date.now() + SOCKET_WAIT_MS;

  // the socket file appears at bind(2), before Firecracker's listen(2), and a
  // call in between is refused; on a loaded host that gap is long enough to hit
  while (!(await probeListening(paths.apiSocket))) {
    if (child.exitCode !== null || Date.now() > deadline) {
      stopPid(child.pid);

      throw new Error(
        `firecracker did not open its API socket (exit ${String(child.exitCode)}): ${readLogTail(paths.logFile)}`,
      );
    }

    await Bun.sleep(2);
  }

  return child.pid;
}

async function probeListening(socketPath: string): Promise<boolean> {
  if (!existsSync(socketPath)) {
    return false;
  }

  try {
    const connection = await Bun.connect({ unix: socketPath, socket: { data: () => {} } });

    connection.end();

    return true;
  } catch {
    return false;
  }
}

// A process that impd started names its own socket in its arguments, which a
// recycled pid does not.
export function probeProcessAlive(pid: number, socket: string, procRoot = '/proc'): boolean {
  const state = readStatFields(pid, procRoot)?.[0];

  if (state === undefined || state === 'Z' || state === 'X') {
    return false;
  }

  try {
    const cmdline = readFileSync(`${procRoot}/${String(pid)}/cmdline`, 'utf8').split('\0');

    return cmdline.includes(socket);
  } catch {
    return false;
  }
}

export interface ExitWatch {
  readonly clock?: Pick<Clock, 'now' | 'sleep'>;
  readonly procRoot?: string;
}

export async function waitForExit(
  pid: number,
  apiSocket: string,
  timeoutMs: number,
  watch: Readonly<ExitWatch> = {},
): Promise<boolean> {
  const clock = watch.clock ?? systemClock;
  const deadline = clock.now() + timeoutMs;

  while (probeProcessAlive(pid, apiSocket, watch.procRoot)) {
    if (clock.now() > deadline) {
      return false;
    }

    await clock.sleep(10);
  }

  return true;
}

export function readLogTail(logFile: string, lines = 20): string {
  try {
    return readRegularFile(logFile).trimEnd().split('\n').slice(-lines).join('\n');
  } catch {
    return '(no log)';
  }
}

export function readPidFile(pidFile: string): number | null {
  try {
    const pid = Number(readRegularFile(pidFile).trim());

    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export function listFirecrackers(procRoot = '/proc'): FoundVm[] {
  const found: FoundVm[] = [];

  for (const pid of listPids(procRoot)) {
    const argv = readCommandLine(pid, procRoot);
    const flag = argv.indexOf('--api-sock');
    const apiSocket = argv[flag + 1];

    if (
      basename(argv[0] ?? '') === 'firecracker' &&
      flag !== -1 &&
      apiSocket !== undefined &&
      probeProcessAlive(pid, apiSocket, procRoot)
    ) {
      // A jailed process can put any socket in its command line, so only its owner shows whose VM
      // it is.
      found.push({ pid, apiSocket, owner: readVmOwner(pid, procRoot) });
    }
  }

  return found;
}

export function readVmOwner(pid: number, procRoot = '/proc'): VmOwner {
  return { uid: readProcessUid(pid, procRoot), cgroup: readProcessCgroup(pid, procRoot) };
}

function readCommandLine(pid: number, procRoot: string): string[] {
  try {
    return readFileSync(`${procRoot}/${String(pid)}/cmdline`, 'utf8').split('\0');
  } catch {
    return [];
  }
}

export function buildFirecrackerCommand(bin: string, apiSocket: string): readonly string[] {
  return [bin, '--api-sock', apiSocket];
}

export function probeJailedFirecracker(pid: number, procRoot = '/proc'): boolean {
  // The jailer passes its --id on to the Firecracker it execs.
  return readCommandLine(pid, procRoot).includes('--id');
}
