import { closeSync, existsSync, openSync, rmSync } from 'node:fs';
import type { Clock } from '@zgeoff/std';
import { readStartTicks, stopPid } from '../../../platform/process/read-stat-fields';
import { VM_DEADLINES } from '../../../platform/process/vm-deadlines';
import { createZeroedFile, setupLogFile, writeRegularFile } from '../../files/write-regular-file';
import { VmSurvivedError } from '../../imps-contract/vm-survived-error';
import type { ImpVmPaths } from '../../storage/vm-paths';
import type { ImpCgroup } from './cpu-cgroups';
import type { JailUser } from './create-jails';
import { readGroupRecord } from './group-record';
import type { GroupProcess } from './group-record';
import {
  buildSpawnArgv,
  isImpVm,
  listPageHandlers,
  probeProcessAlive,
  readLogTail,
  readPidFile,
  readVmOwner,
  waitForExit,
} from './start-firecracker';
import type { SpawnedProcess } from './types';
import { UFFD_STATS_BYTES, UFFD_STATS_LAYOUT } from './uffd-stats-layout';

// the descriptor the handler reads the memory file from, which outlives the
// file's name
const MEM_FILE_FD = 3;
const SOCKET_WAIT_MS = 3000;

interface UffdSpawnOptions {
  readonly stdio: ['ignore', number, number, number, number, number];
}

export type SpawnUffdHandler = (argv: string[], options: UffdSpawnOptions) => SpawnedProcess;

export interface UffdHandlerPlan {
  readonly spawn: SpawnUffdHandler;
  readonly handlerBin: string;
  readonly paths: ImpVmPaths;
  readonly memFile: string;
  readonly jail: JailUser | null;
  readonly cgroup: ImpCgroup | null;
  readonly clock: Pick<Clock, 'now'>;
}

export async function startUffdHandler(plan: Readonly<UffdHandlerPlan>): Promise<number> {
  const paths = plan.paths;

  removeUffdFiles(paths);

  const command = [
    plan.handlerBin,
    '--socket',
    paths.uffdSocket,
    ...(plan.jail === null ? [] : ['--uid', String(plan.jail.uid), '--gid', String(plan.jail.gid)]),
  ];

  const memFd = openSync(plan.memFile, 'r');
  const statsFd = createZeroedFile(paths.uffdStatsFile, UFFD_STATS_BYTES);

  // descriptor 5: the handler sizes the file to the memory file's blocks and marks
  // each block it serves, and the next sleep keeps the marks for its warm
  const touchedFd = createZeroedFile(paths.uffdTouchedFile, 0);
  const log = setupLogFile(paths.logFile);

  const child = plan.spawn(buildSpawnArgv(command, plan.cgroup?.procsPath ?? null, null), {
    stdio: ['ignore', log, log, memFd, statsFd, touchedFd],
  });

  closeSync(memFd);
  closeSync(statsFd);
  closeSync(touchedFd);
  closeSync(log);

  child.unref();

  writeRegularFile(paths.uffdPidFile, `${String(child.pid)}\n`);

  const deadline = plan.clock.now() + SOCKET_WAIT_MS;

  while (!existsSync(paths.uffdSocket)) {
    if (child.exitCode !== null || plan.clock.now() > deadline) {
      stopPid(child.pid);

      throw new Error(
        `the page handler did not open its socket (exit ${String(child.exitCode)}): ${readLogTail(paths.logFile, 5)}`,
      );
    }

    await Bun.sleep(2);
  }

  return child.pid;
}

export function removeUffdFiles(paths: Readonly<ImpVmPaths>): void {
  rmSync(paths.uffdSocket, { force: true });
  rmSync(`${paths.uffdSocket}.new`, { force: true });
  rmSync(paths.uffdPidFile, { force: true });
  rmSync(paths.uffdStatsFile, { force: true });
  rmSync(paths.uffdTouchedFile, { force: true });
}

export interface UffdStats {
  readonly faults: number;
  readonly blocks: number;
  readonly serveMs: number;
}

// The handler counts from its start, and a wake starts a handler of its own,
// so the counts read at the end of a wake are that wake's.
export function readUffdStats(
  paths: Readonly<ImpVmPaths>,
  readFile: (path: string) => Buffer,
): UffdStats {
  const raw = readFile(paths.uffdStatsFile);

  return {
    faults: Number(raw.readBigUInt64LE(UFFD_STATS_LAYOUT.faults)),
    blocks: Number(raw.readBigUInt64LE(UFFD_STATS_LAYOUT.blocks)),
    serveMs: Math.round(Number(raw.readBigUInt64LE(UFFD_STATS_LAYOUT.serveNs)) / 1_000_000),
  };
}

export type HandlerState =
  | { readonly state: 'none' }
  | { readonly state: 'alive'; readonly pid: number }
  | { readonly state: 'gone'; readonly pid: number | null };

// A VM with no pid file has no handler: it booted cold, or restored from its
// memory file. One whose handler is gone waits on its next fault forever.
export function readHandlerState(paths: Readonly<ImpVmPaths>, procRoot = '/proc'): HandlerState {
  if (!existsSync(paths.uffdPidFile)) {
    return { state: 'none' };
  }

  const pid = readPidFile(paths.uffdPidFile);

  return pid !== null && probeProcessAlive(pid, paths.uffdSocket, procRoot)
    ? { state: 'alive', pid }
    : { state: 'gone', pid };
}

// The handler holds the memory file it serves open, and a sleep copies the
// file through it after the file's name is gone, such as a removed template's.
export function buildServedFilePath(handlerPid: number, procRoot = '/proc'): string {
  return `${procRoot}/${String(handlerPid)}/fd/${String(MEM_FILE_FD)}`;
}

// The handler that the pid file names and the one that the group record names are each stopped,
// since a pid file that is missing leaves the record as the only name of a live handler. A handler
// that outlives its SIGKILL throws VmSurvivedError, so no caller drops the record of a live one.
export async function stopUffdHandler(
  paths: Readonly<ImpVmPaths>,
  procRoot = '/proc',
  recorded: Readonly<GroupProcess> | null = null,
): Promise<void> {
  const pids = new Set<number>();

  const handler = readHandlerState(paths, procRoot);

  if (handler.state === 'alive') {
    pids.add(handler.pid);
  }

  // a recycled pid shows another start time, and a process of another socket is no handler
  if (
    recorded !== null &&
    readStartTicks(recorded.pid, procRoot) === recorded.startTicks &&
    probeProcessAlive(recorded.pid, paths.uffdSocket, procRoot)
  ) {
    pids.add(recorded.pid);
  }

  const group = readGroupRecord(paths);
  const unseen = listPageHandlers(paths.uffdSocket, procRoot).filter((pid) => !pids.has(pid));

  for (const pid of unseen) {
    if (!isImpVm(readVmOwner(pid, procRoot), paths.impId, group?.jailUid ?? null)) {
      throw new VmSurvivedError(pid, 'cannot verify the owner of a page handler', group?.vmId);
    }

    pids.add(pid);
  }

  for (const pid of pids) {
    stopPid(pid);
  }

  for (const pid of pids) {
    const exited = await waitForExit(pid, paths.uffdSocket, VM_DEADLINES.killMs, { procRoot });

    if (!exited) {
      throw new VmSurvivedError(pid, `page handler ${String(pid)} survived SIGKILL`);
    }
  }
}

export function requireHandlerBin(handlerBin: string | null): string {
  if (handlerBin === null) {
    throw new Error(
      'a 2 MiB snapshot restores only through the page handler, and IMP_HUGE_PAGES is off',
    );
  }

  return handlerBin;
}

// A load that waits on a page its handler never serves fails as a lost API
// connection, which names nothing that went wrong.
export function explainUffdFailure(
  paths: Readonly<ImpVmPaths>,
  procRoot: string,
  reason: string,
): string {
  return readHandlerState(paths, procRoot).state === 'gone'
    ? `its page handler exited (${reason})`
    : reason;
}
