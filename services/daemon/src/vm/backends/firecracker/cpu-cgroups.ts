import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { getErrorMessage } from '@impz/shared';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { readStartTicks } from '../../../platform/process/read-stat-fields';
import type { GroupProcess } from './group-record';
import { readProcessCgroup } from './read-process-uid';

interface CpuSettings {
  readonly limit: number | null;
  readonly weight: number;
}

const PERIOD_US = 100_000;

// Room above the guest for Firecracker and the page cache of its disk I/O, which the kernel reclaims
// at memory.max before an OOM kill.
const MEMORY_MIN_OVERHEAD_MIB = 256;
const MEMORY_OVERHEAD_DIVISOR = 8;
const BYTES_PER_MIB = 1024 * 1024;

// rmdir answers EBUSY until the kernel lets go of an exited process
const REMOVE_TRIES = 40;
const REMOVE_WAIT_MS = 50;

export interface ImpCgroup {
  readonly procsPath: string;

  // a throttled VMM thread stretches a snapshot's pause past what the guest
  // tolerates, so the limit lifts while a snapshot is made or loaded
  readonly liftLimit: () => void;
  readonly applyLimit: () => void;

  // The kernel kills the VM when its snapshot reaches memory.max while a busy disk holds up the
  // writeback, since a page not yet written can't be reclaimed. So a snapshot runs without the limit.
  // It stays off until the next VM starts, because putting it back could kill in the same way.
  readonly liftMemoryLimit: () => void;
}

export interface CpuStat {
  readonly usageUsec: number;
  readonly throttledUsec: number;
}

export interface CpuCgroups {
  readonly isEnforced: boolean;
  readonly isMemoryEnforced: boolean;
  readonly isPoolCapEnforced: boolean;
  readonly setup: (impId: string, cpu: CpuSettings, memoryMib: number) => ImpCgroup | null;
  readonly writeLimits: (
    impId: string,
    pid: number,
    settings: CpuSettings & {
      readonly memoryMib?: number | undefined;
      readonly pageHandler?: GroupProcess | null;
    },
  ) => void;
  readonly apply: (impId: string, cpu: CpuSettings) => void;
  readonly adopt: (
    impId: string,
    pid: number,
    cpu: CpuSettings & { readonly pageHandler?: GroupProcess | null },
    memoryMib: number,
  ) => void;
  readonly remove: (impId: string) => Promise<void>;
  readonly setGuestMib: (impId: string, guestMib: number) => void;

  // the hugetlb limit of the imp's cgroup, now or at its next setup; see PoolCap
  readonly probeExclusive: (
    impId: string,
    pid: number | null,
    pageHandler?: GroupProcess | null,
  ) => boolean;
  readonly setPoolMib: (impId: string, mib: number | null) => boolean;

  // the pool pages charged to the imp's cgroup, or null for a VM that runs outside it
  readonly readPoolMib: (impId: string, pid: number) => number | null;
  readonly removeOrphans: (impIds: ReadonlySet<string>) => string[];
  readonly readCpuStat: (impId: string, pid?: number) => CpuStat | null;
  readonly readOomKills: (impId: string) => number | null;
  readonly probeOomKillSinceStart: (impId: string) => boolean;
  readonly kill: (impId: string) => void;
}

interface CpuCgroupOptions {
  readonly root: string;
  readonly procRoot?: string;
  readonly rmdir?: (path: string) => void;
  readonly sleep?: (durationMs: number) => Promise<void>;
}

/* @internal */
export function formatCpuMax(limit: number | null): string {
  return limit === null
    ? `max ${String(PERIOD_US)}`
    : `${String(Math.round(limit * PERIOD_US))} ${String(PERIOD_US)}`;
}

/* @internal */
export function parseCpuStat(text: string): CpuStat | null {
  const fields = new Map(
    text
      .split('\n')
      .map((line) => line.split(' '))
      .map(([key, value]) => [key ?? '', Number(value)] as const),
  );

  const usageUsec = fields.get('usage_usec');

  if (usageUsec === undefined || Number.isNaN(usageUsec)) {
    return null;
  }

  return { usageUsec, throttledUsec: fields.get('throttled_usec') ?? 0 };
}

/* @internal */
export function buildMemoryMax(memoryMib: number): string {
  const overhead = Math.max(
    MEMORY_MIN_OVERHEAD_MIB,
    Math.ceil(memoryMib / MEMORY_OVERHEAD_DIVISOR),
  );

  return String((memoryMib + overhead) * BYTES_PER_MIB);
}

/* @internal */
export function parseOomKills(text: string): number | null {
  const match = /^oom_kill (?<count>\d+)$/mu.exec(text);

  return match?.groups === undefined ? null : Number(match.groups['count']);
}

export function createCpuCgroups(options: CpuCgroupOptions): CpuCgroups {
  const imps = join(options.root, 'imps');
  const procRoot = options.procRoot ?? '/proc';
  const rmdir = options.rmdir ?? rmdirSync;
  const sleep = options.sleep ?? Bun.sleep;
  const isEnforced = probeControllerDelegated(imps, 'cpu');
  const isMemoryEnforced = isEnforced && probeControllerDelegated(imps, 'memory');
  const isPoolCapEnforced = isEnforced && probeControllerDelegated(imps, 'hugetlb');
  const getDir = (impId: string): string => join(imps, impId);

  const poolMibs = new Map<string, number | null>();

  // The imps whose next VM starts outside its cgroup, as their last setup left it. A setup for a VM
  // that already runs clears an entry too, so a running VM is asked through readPoolMib.
  const uncapped = new Set<string>();

  const writePoolMax = (impId: string, mib: number | null): void => {
    const limit = mib === null ? 'max' : String(mib * BYTES_PER_MIB);

    writeFileSync(join(getDir(impId), 'hugetlb.2MB.max'), limit);
  };

  const guestMibs = new Map<string, number>();
  const oomBaselines = new Map<string, number>();

  const readOomKills = (impId: string): number | null => {
    try {
      const events = readFileSync(join(getDir(impId), 'memory.events'), 'utf8');

      return parseOomKills(events);
    } catch {
      return null;
    }
  };

  const setOomBaseline = (impId: string): void => {
    oomBaselines.set(impId, readOomKills(impId) ?? 0);
  };

  const writeSettings = (impId: string, cpu: CpuSettings, limit: number | null): void => {
    writeFileSync(join(getDir(impId), 'cpu.weight'), String(cpu.weight));
    writeFileSync(join(getDir(impId), 'cpu.max'), formatCpuMax(limit));
  };

  // memory.high stays at max: its throttling halved a guest's disk throughput
  const writeMemory = (impId: string, guestMib = guestMibs.get(impId)): void => {
    if (!isMemoryEnforced || guestMib === undefined) {
      return;
    }

    const directory = getDir(impId);

    if (!probeMemoryLifted(directory)) {
      writeFileSync(join(directory, 'memory.max'), buildMemoryMax(guestMib));
    }

    writeFileSync(join(directory, 'memory.high'), 'max');
    writeFileSync(join(directory, 'memory.swap.max'), '0');
    writeFileSync(join(directory, 'memory.oom.group'), '1');
  };

  const setup = (impId: string, cpu: CpuSettings, memoryMib: number): ImpCgroup | null => {
    if (!isEnforced) {
      return null;
    }

    // outside the try: a VM whose pool cap cannot be written must not start unlimited
    const poolMib = poolMibs.get(impId);

    if (poolMib !== undefined) {
      mkdirSync(getDir(impId), { recursive: true });
      writePoolMax(impId, poolMib);
    }

    try {
      if (!guestMibs.has(impId)) {
        guestMibs.set(impId, memoryMib);
      }

      mkdirSync(getDir(impId), { recursive: true });
      setOomBaseline(impId);
      writeSettings(impId, cpu, cpu.limit);
      writeMemory(impId);

      uncapped.delete(impId);
    } catch (error) {
      // a VM already in its cgroup stays under its limits; only one still to start runs outside
      if (!probeProcesses(getDir(impId))) {
        if (poolMib !== undefined && poolMib !== null) {
          throw error;
        }

        uncapped.add(impId);
      }

      getImpdLogger('cgroup').warning('cgroup {impId}: {error}; this VM runs unlimited', {
        impId,
        error: getErrorMessage(error),
      });

      return null;
    }

    return {
      procsPath: join(getDir(impId), 'cgroup.procs'),
      liftLimit: () => {
        tryWrite(impId, 'lift the limit', () => {
          writeSettings(impId, cpu, null);
        });
      },
      applyLimit: () => {
        writeSettings(impId, cpu, cpu.limit);
      },
      liftMemoryLimit: () => {
        if (!isMemoryEnforced) {
          return;
        }

        tryWrite(impId, 'lift the memory limit', () => {
          writeFileSync(join(getDir(impId), 'memory.max'), 'max');
        });
      },
    };
  };

  const probeExclusive: CpuCgroups['probeExclusive'] = (impId, pid, pageHandler) => {
    const directory = getDir(impId);

    if (!existsSync(directory)) {
      return pid === null;
    }

    try {
      const members = new Set(readFileSync(join(directory, 'cgroup.procs'), 'utf8').match(/\S+/gu));

      if (pid === null) {
        return members.size === 0;
      }

      if (!members.delete(String(pid))) {
        return false;
      }

      return (
        members.size === 0 ||
        (members.size === 1 &&
          pageHandler !== null &&
          pageHandler !== undefined &&
          members.has(String(pageHandler.pid)) &&
          pageHandler.startTicks > 0 &&
          readStartTicks(pageHandler.pid, procRoot, true) === pageHandler.startTicks)
      );
    } catch {
      return false;
    }
  };

  return {
    isEnforced,
    isMemoryEnforced,
    isPoolCapEnforced,
    setup,
    probeExclusive,
    setPoolMib: (impId, mib) => {
      if (!isPoolCapEnforced || (mib !== null && uncapped.has(impId))) {
        return false;
      }

      if (existsSync(getDir(impId))) {
        try {
          writePoolMax(impId, mib);
        } catch (error) {
          getImpdLogger('cgroup').warning('cgroup {impId}: set the huge page limit: {error}', {
            impId,
            error: getErrorMessage(error),
          });

          return false;
        }
      }

      poolMibs.set(impId, mib);

      return true;
    },
    readPoolMib: (impId, pid) => {
      if (!isPoolCapEnforced || readProcessCgroup(pid, procRoot) !== `/imps/${impId}`) {
        return null;
      }

      try {
        const current = readFileSync(join(getDir(impId), 'hugetlb.2MB.current'), 'utf8');

        return Number(current) / BYTES_PER_MIB;
      } catch {
        return null;
      }
    },
    writeLimits: (impId, pid, settings) => {
      if (!isEnforced || uncapped.has(impId) || !probeMember(getDir(impId), pid)) {
        throw new Error(`No CPU cgroup for ${impId}`);
      }

      if (!probeExclusive(impId, pid, settings.pageHandler)) {
        throw new Error(`VM does not exclusively own the cgroup for ${impId}`);
      }

      if (settings.memoryMib !== undefined && !isMemoryEnforced) {
        throw new Error(`No memory controller for ${impId}`);
      }

      if (settings.memoryMib !== undefined && probeMemoryLifted(getDir(impId))) {
        throw new Error(`The memory limit is lifted for ${impId}`);
      }

      writeSettings(impId, settings, settings.limit);

      if (settings.memoryMib !== undefined) {
        writeMemory(impId, settings.memoryMib);

        guestMibs.set(impId, settings.memoryMib);
      }
    },
    apply: (impId, cpu) => {
      if (isEnforced && existsSync(getDir(impId))) {
        tryWrite(impId, 'apply the limit', () => {
          writeSettings(impId, cpu, cpu.limit);
        });
      }
    },
    adopt: (impId, pid, cpu, memoryMib) => {
      if (!isEnforced) {
        return;
      }

      if (!probeExclusive(impId, pid, cpu.pageHandler) && !probeExclusive(impId, null)) {
        return;
      }

      if (
        readProcessCgroup(pid, procRoot) === `/imps/${impId}` ||
        (probeProcesses(getDir(impId)) && probeMember(getDir(impId), pid))
      ) {
        setOomBaseline(impId);

        tryWrite(impId, 'restore the configured CPU limits', () => {
          writeSettings(impId, cpu, cpu.limit);
        });

        return;
      }

      const cgroup = setup(impId, cpu, memoryMib);

      if (cgroup !== null) {
        tryWrite(impId, `move pid ${String(pid)}`, () => {
          writeFileSync(cgroup.procsPath, String(pid));
        });
      }
    },
    setGuestMib: (impId, guestMib) => {
      if (isMemoryEnforced && existsSync(getDir(impId))) {
        writeMemory(impId, guestMib);
      }

      guestMibs.set(impId, guestMib);
    },
    remove: async (impId) => {
      guestMibs.delete(impId);
      oomBaselines.delete(impId);
      poolMibs.delete(impId);
      uncapped.delete(impId);

      if (!isEnforced) {
        return;
      }

      for (let attempt = 1; existsSync(getDir(impId)); attempt += 1) {
        try {
          rmdir(getDir(impId));

          return;
        } catch (error) {
          if (!isBusy(error) || attempt === REMOVE_TRIES) {
            getImpdLogger('cgroup').warning('cgroup {impId}: remove: {error}', {
              impId,
              error: getErrorMessage(error),
            });

            return;
          }
        }

        await sleep(REMOVE_WAIT_MS);
      }
    },
    removeOrphans: (impIds) => {
      if (!isEnforced) {
        return [];
      }

      const orphans = readdirSync(imps, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !impIds.has(entry.name))
        .map((entry) => entry.name);

      for (const impId of orphans) {
        tryWrite(impId, 'remove an orphan', () => {
          rmdirSync(getDir(impId));
        });
      }

      return orphans;
    },
    kill: (impId) => {
      if (isEnforced && existsSync(getDir(impId))) {
        tryWrite(impId, 'kill', () => {
          writeFileSync(join(getDir(impId), 'cgroup.kill'), '1');
        });
      }
    },
    readOomKills,
    probeOomKillSinceStart: (impId) => {
      const baseline = oomBaselines.get(impId);

      return baseline !== undefined && (readOomKills(impId) ?? 0) > baseline;
    },
    readCpuStat: (impId, pid) => {
      try {
        if (pid !== undefined && !probeMember(getDir(impId), pid)) {
          return null;
        }

        const stat = readFileSync(join(getDir(impId), 'cpu.stat'), 'utf8');

        return parseCpuStat(stat);
      } catch {
        return null;
      }
    },
  };
}

function probeMember(directory: string, pid: number): boolean {
  return readFileSync(join(directory, 'cgroup.procs'), 'utf8')
    .trim()
    .split(/\s+/u)
    .includes(String(pid));
}

// The kernel keeps the lift, so a restart of impd in the middle of a snapshot loses nothing.
function probeMemoryLifted(directory: string): boolean {
  try {
    return (
      probeProcesses(directory) &&
      readFileSync(join(directory, 'memory.max'), 'utf8').trim() === 'max'
    );
  } catch {
    return false;
  }
}

function probeProcesses(directory: string): boolean {
  try {
    return readFileSync(join(directory, 'cgroup.procs'), 'utf8').trim() !== '';
  } catch {
    return false;
  }
}

function probeControllerDelegated(imps: string, controller: string): boolean {
  try {
    const delegated = readFileSync(join(imps, 'cgroup.subtree_control'), 'utf8');

    return delegated.split(/\s+/u).includes(controller);
  } catch {
    return false;
  }
}

function isBusy(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'EBUSY';
}

function tryWrite(impId: string, what: string, write: () => void): void {
  try {
    write();
  } catch (error) {
    getImpdLogger('cgroup').warning('cgroup {impId}: {what}: {error}', {
      impId,
      what,
      error: getErrorMessage(error),
    });
  }
}
