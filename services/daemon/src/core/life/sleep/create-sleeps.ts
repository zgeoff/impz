import { statSync } from 'node:fs';
import { formatImpRef } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import { readImpById } from '../../../platform/db/list-imps';
import { isImpdError } from '../../../platform/errors/impd-error';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { createSemaphore } from '../../../platform/process/semaphore';
import { SleepOomKillError } from '../../../vm/imps-contract/sleep-oom-kill-error';
import { buildFirecrackerHandle } from '../../../vm/imps-contract/vm-handle';
import type { VmHandle } from '../../../vm/imps-contract/vm-handle';
import { dropTouchedBlocks, keepTouchedBlocks } from '../../../vm/runtime';
import { FORCED_SLEEP_KIND } from '../../../vm/runtime/sleep-params';
import { buildSnapshotIdentity, encodeSnapshotMeta } from '../../../vm/sleep/snapshot-meta';
import { readVmIdentity } from '../../../vm/sleep/vm-identity';
import { waitForGuestAge } from '../../../vm/sleep/wait-for-guest-age';
import type { ImpPaths } from '../../../vm/storage/build-imp-paths';
import { OOM_KILL_TRIGGER } from '../../state/constants';
import { requireTransition } from '../../state/require-transition';
import { toHeldRecord } from '../../turns/to-held-record';
import type { HeldRecord } from '../../turns/types';
import { writeIdentity } from '../boot/write-boot-identity';
import { buildPlacement } from '../start/build-placement';
import { formatTimings } from '../start/format-timings';
import { readFailedVM } from './read-failed-vm';
import { readPluggedMib } from './read-plugged-mib';
import { readSleepRamMib } from './read-sleep-ram-mib';
import { shrinkForSleep } from './shrink-for-sleep';
import type { SleepRequest, SleepsDependencies, YoungGuestWait } from './types';

// Each snapshot write puts the whole memory file through the page cache, so only a few run at once.
const SLEEP_CONCURRENCY = 2;
const ALWAYS_WAIT: YoungGuestWait = { wait: true, probeWanted: () => Promise.resolve(true) };

interface SleepWork {
  readonly imp: HeldRecord;
  readonly handle: VmHandle;
  readonly paths: ImpPaths;
  readonly reason: string;
  readonly request: SleepRequest;
  readonly requestedAtMs: number;
  readonly waitedMs: number;
}

export interface Sleeps {
  // Saves the memory of a running imp and stops its VM. Returns the imp asleep, or as it was when
  // the wait for a young guest gave way to a use.
  readonly sleepImp: (
    imp: HeldRecord,
    reason: string,
    request: SleepRequest,
    youngGuest?: YoungGuestWait,
  ) => Promise<HeldRecord>;

  // runs other work that writes a guest's memory in one of the slots that the sleeps share
  readonly runInSlot: <T>(work: () => Promise<T>) => Promise<T>;
}

export function createSleeps(deps: Readonly<SleepsDependencies>): Sleeps {
  const slots = createSemaphore(SLEEP_CONCURRENCY);

  const sleepWithRoom = async (work: SleepWork): Promise<HeldRecord> => {
    const imp = work.imp;
    const handle = work.handle;
    const paths = work.paths;
    const request = work.request;

    const pluggedMib = await shrinkForSleep(deps, imp, handle);
    const readMib = await readSleepRamMib(deps, handle);

    const ramMib = readMib ?? 0;

    const [sessions, metadata] = await Promise.all([
      deps.readSessions(handle),
      deps.readSnapshotMetadata(handle),
    ]);

    const startedAtMs = deps.sleepTiming.now();

    dropTouchedBlocks(paths);

    const base = await deps.sleepMemory.readBase(imp.id);

    const booted = readVmIdentity(paths);
    const isOnHugePages = booted?.hugePages === '2M';

    const { createdAt: _createdAt, ...meta } = encodeSnapshotMeta(
      {
        ...buildSnapshotIdentity(booted, deps.identity),
        createdAt: 0,
        memoryMib: imp.memoryMib,
        ramMib,

        // a guest on the pool saves 0 too: its wake charges its maximum where no size is saved
        ...(pluggedMib !== null && (pluggedMib > 0 || isOnHugePages) && { pluggedMib }),
        sessions,
      },
      metadata,
    );

    let timings: Readonly<Record<string, number>>;

    try {
      // A sleep that a restart cut ends in the next impd, without the lines below: it keeps no
      // touched-block list, starts no memory warm-up and logs nothing, so its next wake on huge
      // pages reads cold.
      timings = await slots.run(() =>
        deps.saves.sleepVM(handle, {
          ...buildPlacement(imp),
          ...(typeof request === 'object' ? { forced: request } : { stopHow: request }),
          ...(base !== null && {
            base: { artifactId: base.artifact.id, storageKey: base.artifact.storageKey },
          }),
          ...(pluggedMib !== null && { pluggedMib }),
          commit: {
            trigger: work.reason,
            prepareMs: Math.round(startedAtMs - work.requestedAtMs),
            meta,
          },
        }),
      );
    } catch (error) {
      throw await settleFailure(work, error);
    }

    deps.tracker.endVm(imp.id, handle.vmId);

    keepTouchedBlocks(paths);

    if (booted !== null && (booted.bootReason !== null || (booted.fallback ?? null) !== null)) {
      writeIdentity(imp, paths, { ...booted, bootReason: null, fallback: null });
    }

    const sleepMs = Math.round(deps.sleepTiming.now() - startedAtMs);

    const slept = await deps.sleepMemory.read(imp.id);

    const memFileMib = slept === null ? 0 : readDiskMib(slept.memFile);

    getImpdLogger('imps')
      .with({ imp: imp.name })
      .info(
        'asleep in {sleepMs}ms ({reason}){waited}, ram {ramMib} MiB{plugged}, mem file {memFile} MiB on disk, {timings}',
        {
          sleepMs: String(sleepMs),
          reason: work.reason,
          waited: work.waitedMs > 0 ? `, waited ${String(work.waitedMs)}ms for a young guest` : '',
          ramMib: String(ramMib),
          plugged: pluggedMib === null ? '' : `, ${String(pluggedMib)} MiB plugged`,
          memFile: String(memFileMib),
          timings: formatTimings(timings),
        },
      );

    // the sleep committed the row as sleeping, in the step that moved the memory in place
    const record = await readImpById(deps.db, imp.id);

    invariant(record !== undefined, `imp ${imp.id} vanished while it slept`);

    deps.inners.forget(imp.id);

    // On ZFS a sleep leaves the new file out of the page cache, so the next
    // wake's handler would read each block cold.
    if (isOnHugePages && slept !== null) {
      deps.memoryWarm?.start({
        impID: imp.id,
        name: imp.name,
        memFile: slept.memFile,
        blockList: paths.memTouched,
      });
    }

    return toHeldRecord(imp, record);
  };

  // writes on the imp's row what a failed sleep left of its VM, and returns what the caller gets
  const settleFailure = async (work: SleepWork, error: unknown): Promise<unknown> => {
    const imp = work.imp;
    const vmID = work.handle.vmId;

    if (typeof work.request === 'object') {
      if (isImpdError(error, 'SERVICE_UNAVAILABLE')) {
        return error;
      }

      if (isImpdError(error, 'PARKED')) {
        const parked = deps
          .listParked()
          .find((entry) => entry.targetId === imp.id && entry.kind === FORCED_SLEEP_KIND);

        if (parked?.step === 'commitMemory' || parked?.step === 'removeGroup') {
          deps.tracker.endVm(imp.id, vmID);
        }

        return error;
      }
    }

    const left = await readFailedVM(deps, imp.id, work.handle, error);

    if (left === 'running') {
      return error;
    }

    if (left === 'unsettled') {
      const message = getErrorMessage(error).split('\n')[0] ?? '';

      getImpdLogger('imps')
        .with({ imp: imp.name, vmID })
        .warning('could not confirm VM exit after a failed sleep: {message}', { message });

      deps.holdSurvivor(imp, vmID, undefined);

      await deps.updateState(imp, {
        kind: 'failed',
        survivor: vmID,
        error: `could not stop: ${message}`,
      });

      return error;
    }

    // A snapshot's page cache counts against the cgroup's memory limit.
    const isOomKill = error instanceof SleepOomKillError;
    const message = getErrorMessage(error);
    const failure = isOomKill ? `${OOM_KILL_TRIGGER} (${message})` : message;

    getImpdLogger('imps')
      .with({ imp: imp.name })
      .warning('sleep failed after firecracker stopped: {failure}', { failure });

    const writeDrop = await deps.prepareMemoryDrop(imp.id);

    await deps.updateState(
      imp,
      {
        kind: 'stopped',
        unexpected: true,
        trigger: isOomKill ? OOM_KILL_TRIGGER : work.reason,
        oom: isOomKill,
      },
      writeDrop,
    );

    return isOomKill ? new Error(`sleep failed: ${OOM_KILL_TRIGGER}`, { cause: error }) : error;
  };

  return {
    sleepImp: async (imp, reason, request, youngGuest = ALWAYS_WAIT) => {
      requireTransition(imp.state, 'sleeping', 'sleep');
      invariant(imp.vmId !== null, `${formatImpRef(imp)} is running without a VM`);

      const requestedAtMs = deps.sleepTiming.now();
      const paths = deps.findPaths(imp.id);
      const handle = buildFirecrackerHandle(imp.vmId);

      // The memory file is written in full before its holes are dug, so no wait
      // or pause starts unless the disk has room for all of it.
      const memFileMib = imp.memoryMib + (await readPluggedMib(deps, imp, handle));

      return deps.diskBudget.withRoom(memFileMib * 1024 * 1024, async () => {
        const waitedMs = youngGuest.wait
          ? await waitForGuestAge({
              readUptimeMs: () => deps.vms.readGuestUptimeMs(handle),
              minUptimeMs: deps.config.sleepMinGuestUptimeMs,
              isWanted: youngGuest.probeWanted,
              now: deps.sleepTiming.now,
              sleep: deps.sleepTiming.sleep,
            })
          : 0;

        if (waitedMs === null) {
          getImpdLogger('imps')
            .with({ imp: imp.name })
            .info('sleep ({reason}) gave way: the imp turned busy', { reason });

          return imp;
        }

        return sleepWithRoom({ imp, paths, handle, reason, waitedMs, requestedAtMs, request });
      });
    },
    runInSlot: slots.run,
  };
}

function readDiskMib(path: string): number {
  try {
    return Math.round((statSync(path).blocks * 512) / 1_048_576);
  } catch {
    return 0;
  }
}
