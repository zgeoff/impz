import { closeSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { basename } from 'node:path';
import { getErrorMessage } from '@impz/shared';
import type { Clock } from '@zgeoff/std';
import { isRecord, systemClock } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { VmSurvivedError } from '../../../core/drivers/vm/vm-survived-error';
import { IMPD_USER } from '../../../platform/process/impd-user';
import {
  isMissingProcessError,
  listPids,
  readStartTicks,
  readStatFields,
  stopPid,
} from '../../../platform/process/read-stat-fields';
import { VM_DEADLINES } from '../../../platform/process/vm-deadlines';
import {
  readRegularFile,
  readRegularFileEnd,
  setupLogFile,
  writeRegularFile,
} from '../../files/write-regular-file';
import type { VmPaths } from '../../storage/vm-paths';
import type { GroupLaunch } from './create-group-launch';
import { readProcessCgroup, readProcessUid } from './read-process-uid';
import type { SpawnVm } from './types';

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

// Whether a process that no record names may be a VM of this imp. The cgroup names its imp. Without
// one, only a process that runs as impd surely names its own socket: a jailed one can name any.
export function isPossibleImpVm(stray: FoundVm, impId: string, apiSocket: string): boolean {
  if (stray.apiSocket === apiSocket) {
    return true;
  }

  const cgroup = stray.owner.cgroup;

  if (cgroup?.startsWith('/imps/') === true) {
    return cgroup === `/imps/${impId}`;
  }

  return cgroup === null || stray.owner.uid !== IMPD_USER.uid;
}

const SOCKET_WAIT_MS = 3000;

// A process that runs outside the jailer joins its namespace first: the jailer joins its own, from
// its --netns.
export function buildSpawnArgv(
  command: readonly string[],
  cgroupProcs: string | null,
  mergeWrapper: string | null,
  netnsPath: string | null = null,
): string[] {
  // The KSM merge flag survives the jailer's setuid and exec, so `mergeWrapper` runs outside the
  // chroot, which needs no copy of it.
  const wrapped = wrapInNamespace(command, mergeWrapper, netnsPath);

  if (cgroupProcs === null) {
    return ['setsid', ...wrapped];
  }

  return ['sh', '-c', 'echo $$ > "$1" && shift && exec setsid "$@"', 'sh', cgroupProcs, ...wrapped];
}

export interface FirecrackerLaunch {
  readonly spawn: SpawnVm;

  readonly mergeWrapper?: string | null;

  // the namespace's path, for a VM that runs without the jailer
  readonly netnsPath?: string | null;
  readonly group?: GroupLaunch | null;
  readonly clock: Pick<Clock, 'now'>;
}

export async function startFirecracker(
  command: readonly string[],
  paths: Readonly<Pick<VmPaths, 'apiSocket' | 'vsockSocket' | 'logFile' | 'pidFile'>>,
  cgroupProcs: string | null,
  launch: Readonly<FirecrackerLaunch>,
) {
  const group = launch.group ?? null;
  const mergeWrapper = launch.mergeWrapper ?? null;

  rmSync(paths.apiSocket, { force: true });
  rmSync(paths.vsockSocket, { force: true });

  const log = setupLogFile(paths.logFile);
  const argv = buildSpawnArgv(command, cgroupProcs, mergeWrapper, launch.netnsPath ?? null);

  // A parent killed before saving the process identity closes the pipe. The child then exits
  // before it can bind the API or open anything writable.
  const commandLine =
    group === null
      ? argv
      : [
          'sh',
          '-c',
          'IFS= read -r go && [ "$go" = launch ] && exec "$@" </dev/null',
          'sh',
          ...argv,
        ];

  let child: ReturnType<SpawnVm>;

  try {
    group?.begin();

    child = launch.spawn(commandLine, {
      stdin: group === null ? 'ignore' : 'pipe',
      stdout: log,
      stderr: log,
    });
  } finally {
    closeSync(log);
  }

  child.unref();

  let startTicks: number | null | undefined;

  try {
    startTicks = readStartTicks(child.pid, '/proc', true);

    writeRegularFile(paths.pidFile, `${String(child.pid)}\n`);

    if (group !== null) {
      invariant(startTicks !== null, 'the launch process exited before its PID was recorded');

      group.setVmm({ pid: child.pid, startTicks });

      const pipe = child.stdin;

      invariant(
        pipe !== undefined && pipe !== null && typeof pipe !== 'number',
        'missing launch pipe',
      );

      await pipe.write('launch\n');
      await pipe.end();
    }

    const deadline = launch.clock.now() + SOCKET_WAIT_MS;

    // the socket file appears at bind(2), before Firecracker's listen(2), and a
    // call in between is refused; on a loaded host that gap is long enough to hit
    while (!(await probeListening(paths.apiSocket))) {
      if (child.exitCode !== null || launch.clock.now() > deadline) {
        throw new Error(
          `firecracker did not open its API socket (exit ${String(child.exitCode)}): ${readLogTail(paths.logFile)}`,
        );
      }

      await Bun.sleep(2);
    }
  } catch (error) {
    if (!(await stopFailedLaunch(child, startTicks, launch.clock))) {
      throw new VmSurvivedError(child.pid, getErrorMessage(error), group?.handle.vmId);
    }

    throw error;
  }

  return child.pid;
}

async function stopFailedLaunch(
  child: ReturnType<SpawnVm>,
  startTicks: number | null | undefined,
  clock: Pick<Clock, 'now'>,
): Promise<boolean> {
  const deadline = clock.now() + VM_DEADLINES.killMs;

  const probeAlive = () => {
    if (child.exitCode !== null || startTicks === null) {
      return false;
    }

    const current = readStartTicks(child.pid, '/proc', true);

    return current !== null && (startTicks === undefined || current === startTicks);
  };

  try {
    if (startTicks !== undefined && probeAlive()) {
      stopPid(child.pid);
    }

    while (probeAlive()) {
      if (clock.now() >= deadline) {
        return false;
      }

      await Bun.sleep(2);
    }

    return true;
  } catch {
    return false;
  }
}

function wrapInNamespace(
  command: readonly string[],
  mergeWrapper: string | null,
  netnsPath: string | null,
): readonly string[] {
  if (netnsPath === null) {
    return mergeWrapper === null ? command : [mergeWrapper, ...command];
  }

  // ksm-exec joins the namespace itself, as it sets the merge flag; without it, nsenter does
  return mergeWrapper === null
    ? ['nsenter', `--net=${netnsPath}`, '--', ...command]
    : [mergeWrapper, '--netns', netnsPath, ...command];
}

export async function probeListening(socketPath: string): Promise<boolean> {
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

export function probeProcessAlive(
  pid: number,
  socket: string,
  procRoot = '/proc',
  identity?: 'legacy',
): boolean {
  const isLegacy = identity === 'legacy';

  try {
    const state = readStatFields(pid, procRoot, isLegacy)?.[0];

    if (state === undefined || state === 'Z' || state === 'X') {
      return false;
    }

    const argv = readCommandLine(pid, procRoot, isLegacy);

    if (!isLegacy) {
      return argv.includes(socket);
    }

    const flag = argv.indexOf('--api-sock');

    // A zero-byte read can mean exec is still in progress. Even an empty first argument has a
    // NUL terminator, so splitting it leaves at least two entries.
    const isZeroByteRead = argv.length === 1 && argv[0] === '';

    return isZeroByteRead || (flag !== -1 && argv[flag + 1] === socket);
  } catch {
    return isLegacy;
  }
}

export interface ExitWatch {
  readonly clock?: Pick<Clock, 'now' | 'sleep'>;
  readonly procRoot?: string;
  readonly startTicks?: number;
}

export async function waitForExit(
  pid: number,
  apiSocket: string,
  timeoutMs: number,
  watch: Readonly<ExitWatch> = {},
): Promise<boolean> {
  const clock = watch.clock ?? systemClock;
  const deadline = clock.now() + timeoutMs;

  const mayStillRun = () => {
    if (watch.startTicks === undefined) {
      return probeProcessAlive(pid, apiSocket, watch.procRoot);
    }

    try {
      return readStartTicks(pid, watch.procRoot, true) === watch.startTicks;
    } catch {
      return true;
    }
  };

  while (mayStillRun()) {
    if (clock.now() > deadline) {
      return false;
    }

    await clock.sleep(10);
  }

  return true;
}

// A guest writes the log, and can fill it with one endless line.
const LOG_TAIL_MAX_BYTES = 16 * 1024;

export function readLogTail(logFile: string, lines = 20): string {
  try {
    return readRegularFileEnd(logFile, LOG_TAIL_MAX_BYTES)
      .trimEnd()
      .split('\n')
      .slice(-lines)
      .join('\n');
  } catch {
    return '(no log)';
  }
}

export function readPidFile(pidFile: string, strict = false): number | null {
  try {
    const pid = Number(readRegularFile(pidFile).trim());

    if (Number.isSafeInteger(pid) && pid > 0) {
      return pid;
    }

    throw new Error(`Invalid VM PID at ${pidFile}`);
  } catch (error) {
    if (strict && !(isRecord(error) && error['code'] === 'ENOENT')) {
      throw error;
    }

    return null;
  }
}

export function listFirecrackers(
  procRoot = '/proc',
  strict = false,
  firecrackerBin = 'firecracker',
): FoundVm[] {
  const name = basename(firecrackerBin);
  const found: FoundVm[] = [];

  for (const pid of listPids(procRoot)) {
    const argv = readCommandLine(pid, procRoot, strict);
    const executable = basename(argv[0] ?? '');
    const flag = argv.indexOf('--api-sock');
    const apiSocket = argv[flag + 1];

    if (executable !== 'firecracker' && executable !== name) {
      continue;
    }

    if (flag === -1 || apiSocket === undefined || apiSocket === '') {
      if (strict && executable === 'firecracker') {
        throw new Error('Cannot identify a Firecracker process.');
      }

      continue;
    }

    if (strict || probeProcessAlive(pid, apiSocket, procRoot)) {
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

function readCommandLine(pid: number, procRoot: string, strict = false): string[] {
  try {
    return readFileSync(`${procRoot}/${String(pid)}/cmdline`, 'utf8').split('\0');
  } catch (error) {
    if (strict && !isMissingProcessError(error)) {
      throw error;
    }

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

export function listPageHandlers(socket: string, procRoot: string): number[] {
  return listPids(procRoot).filter((pid) => {
    const argv = readCommandLine(pid, procRoot);
    const flag = argv.indexOf('--socket');

    return flag !== -1 && argv[flag + 1] === socket && probeProcessAlive(pid, socket, procRoot);
  });
}
