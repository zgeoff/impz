import { statSync } from 'node:fs';
import { formatImpRef } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { buildPlacement } from '../../core/life/start/build-placement';
import { formatTimings } from '../../core/life/start/format-timings';
import type { SleepRequest } from '../../core/life/stop/create-stored-stops';
import type { ReadSnapshotMetadata } from '../../core/life/stop/types';
import { OOM_KILL_TRIGGER } from '../../core/state/constants';
import { requireTransition } from '../../core/state/require-transition';
import type { ObservedImpFact } from '../../core/state/types';
import { toHeldRecord } from '../../core/turns/to-held-record';
import type { HeldRecord } from '../../core/turns/types';
import { readImpById } from '../../platform/db/list-imps';
import { isImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { toSeenSessions } from '../../vm/agent-client/seen-session';
import type { SeenSession } from '../../vm/agent-client/seen-session';
import { sendActivity } from '../../vm/agent-client/send-agent-request';
import { SleepOomKillError } from '../../vm/imps-contract/sleep-oom-kill-error';
import type { VmHandle } from '../../vm/imps-contract/vm-handle';
import { VmSurvivedError } from '../../vm/imps-contract/vm-survived-error';
import { shrinkGuest } from '../../vm/memory/shrink-guest';
import { dropTouchedBlocks, keepTouchedBlocks } from '../../vm/runtime';
import { readMemoryCapturePlan } from '../../vm/runtime/read-memory-capture-plan';
import { FORCED_SLEEP_KIND } from '../../vm/runtime/sleep-params';
import { buildSnapshotIdentity, encodeSnapshotMeta } from '../../vm/sleep/snapshot-meta';
import { readVmIdentity } from '../../vm/sleep/vm-identity';
import type { VmIdentity } from '../../vm/sleep/vm-identity';
import { waitForGuestAge } from '../../vm/sleep/wait-for-guest-age';
import type { ImpPaths } from '../../vm/storage/build-imp-paths';
import { dialImpAgent } from './dial-imp-agent';
import { dropSleepMemory } from './drop-sleep-memory';
import { findImpHandle } from './find-imp-handle';
import { holdSurvivorPool } from './hold-survivor-pool';
import type { ImpContext } from './imp-context';
import { readPluggedMib } from './read-plugged-mib';
import { readSleepRamMib } from './read-sleep-ram-mib';

const SLEEP_SHRINK_LIMIT_MS = 2000;

export type YoungGuestWait =
  | { readonly wait: false }
  | { readonly wait: true; readonly isWanted: () => Promise<boolean> };

const ALWAYS_WAIT: YoungGuestWait = {
  wait: true,
  isWanted: () => Promise.resolve(true),
};

interface SleepDeps {
  readonly readSnapshotMetadata?: ReadSnapshotMetadata | undefined;
  readonly context: ImpContext;
  readonly updateState: (imp: HeldRecord, change: Readonly<ObservedImpFact>) => Promise<HeldRecord>;
  readonly writeIdentity: (imp: HeldRecord, paths: ImpPaths, identity: VmIdentity) => void;

  readonly withSleepSlot: <T>(task: () => Promise<T>) => Promise<T>;
}

interface SleepWithRoomOptions {
  readonly imp: HeldRecord;
  readonly paths: ImpPaths;
  readonly handle: VmHandle;
  readonly reason: string;
  readonly waitedMs: number;
  readonly requestedAt: number;
  readonly request: SleepRequest;
}

// a running imp's guest while a capture takes its memory
export interface PausedGuests {
  readonly readPlan: (imp: HeldRecord, trigger: string) => ReturnType<typeof readMemoryCapturePlan>;

  // holds the guest for the work, and writes on its row what a failure left of it
  readonly runHeld: <T>(imp: HeldRecord, work: () => Promise<T>) => Promise<T>;
  readonly writeFailure: (imp: HeldRecord, error: unknown) => Promise<void>;
}

interface SleepImpVm {
  readonly sleepImpVm: (
    imp: HeldRecord,
    reason: string,
    request: SleepRequest,
    youngGuest?: YoungGuestWait,
  ) => Promise<HeldRecord>;
  readonly pausedGuests: PausedGuests;
}

export function makeSleepImpVm(deps: SleepDeps): SleepImpVm {
  const context = deps.context;
  const updateState = deps.updateState;
  const writeIdentity = deps.writeIdentity;

  const readSessionsForSleep = async (imp: HeldRecord) => {
    const activity = await toSettledResult(sendActivity(dialImpAgent(context.vms, imp)));

    const seen =
      activity.status === 'fulfilled' && activity.value.hasSessionList !== false
        ? toSeenSessions(activity.value.sessions, new Date(context.now()))
        : (context.readLegacySessions?.(imp.vmId) ?? []);

    return seen.map((session) => setDetached(session));
  };

  const shrinkForSleep = async (imp: HeldRecord, handle: VmHandle): Promise<number | null> => {
    const hotplug = context.vms.hotplug;

    if (imp.maxMemoryMib <= imp.memoryMib || hotplug === null) {
      return null;
    }

    try {
      const shrunk = await shrinkGuest(hotplug, handle, {
        timeLimitMs: SLEEP_SHRINK_LIMIT_MS,
        now: context.now,
        sleep: context.sleep,
        isHeld: (guest) => {
          context.swapActivity.observe(imp.id, guest, context.now());

          return context.swapActivity.isHolding(imp.id, context.now());
        },
      });

      const pluggedMib = shrunk.pluggedMib;

      context.pluggedSizes.write(imp.id, pluggedMib);

      return pluggedMib;
    } catch (error) {
      getImpdLogger('imps')
        .with({ imp: imp.name })
        .warning('no shrink before the sleep: {error}', { error: getErrorMessage(error) });

      return readPluggedMib(context, imp, handle);
    }
  };

  const sleepWithRoom = async (options: SleepWithRoomOptions): Promise<HeldRecord> => {
    const imp = options.imp;
    const paths = options.paths;
    const handle = options.handle;
    const reason = options.reason;
    const waitedMs = options.waitedMs;
    const request = options.request;

    const pluggedMib = await shrinkForSleep(imp, handle);
    const sleepRamMib = await readSleepRamMib(context, imp);

    const ramMib = sleepRamMib ?? 0;

    const [sessions, snapshotMetadata] = await Promise.all([
      readSessionsForSleep(imp),
      deps.readSnapshotMetadata?.(dialImpAgent(context.vms, imp)),
    ]);

    const started = context.sleepTiming.now();

    dropTouchedBlocks(paths);

    const base = await context.sleepMemory.readBase(imp.id);

    const booted = readVmIdentity(paths);
    const isOnHugePages = booted?.hugePages === '2M';

    const timestamped = encodeSnapshotMeta(
      {
        ...buildSnapshotIdentity(booted, context.identity),
        createdAt: 0,
        memoryMib: imp.memoryMib,
        ramMib,

        // a guest on the pool saves 0 too: its wake charges its maximum where no size is saved
        ...(pluggedMib !== null && (pluggedMib > 0 || isOnHugePages) && { pluggedMib }),
        sessions,
      },
      snapshotMetadata,
    );

    const { createdAt: _createdAt, ...meta } = timestamped;
    let timings: Readonly<Record<string, number>>;

    try {
      // A sleep that a restart cut and recover() finished never reaches the lines below: it keeps no
      // touched-block list, starts no memory warm-up and logs nothing, so its next wake on huge
      // pages reads cold.
      timings = await deps.withSleepSlot(() =>
        context.saves.sleepVM(handle, {
          ...buildPlacement(imp),
          ...(typeof request === 'object' ? { forced: request } : { stopHow: request }),
          ...(base !== null && {
            base: { artifactId: base.artifact.id, storageKey: base.artifact.storageKey },
          }),
          ...(pluggedMib !== null && { pluggedMib }),
          commit: { trigger: reason, prepareMs: Math.round(started - options.requestedAt), meta },
        }),
      );
    } catch (error) {
      if (typeof request === 'object' && isImpdError(error, 'SERVICE_UNAVAILABLE')) {
        throw error;
      }

      if (typeof request === 'object' && isImpdError(error, 'PARKED')) {
        const parked = context
          .listParked()
          .find((entry) => entry.targetId === imp.id && entry.kind === FORCED_SLEEP_KIND);

        if (parked?.step === 'commitMemory' || parked?.step === 'removeGroup') {
          context.tracker.endVm(imp.id, handle.vmId);
        }

        throw error;
      }

      const reportedSurvivor = error instanceof VmSurvivedError;
      const isAlive = reportedSurvivor ? false : await context.vms.probeVm(handle);

      if (isAlive) {
        throw error;
      }

      // A missing group or unreadable owner can hide a VM that still holds the disk.
      if (reportedSurvivor || !context.vms.probeVmGone(imp.id, handle.vmId)) {
        const message = getErrorMessage(error).split('\n')[0] ?? '';

        getImpdLogger('imps')
          .with({ imp: imp.name, vmID: handle.vmId })
          .warning('could not confirm VM exit after a failed sleep: {message}', { message });

        holdSurvivorPool(context, imp, handle);

        await updateState(imp, {
          kind: 'failed',
          survivor: handle.vmId,
          error: `could not stop: ${message}`,
        });

        throw error;
      }

      // A snapshot's page cache counts against the cgroup's memory limit.
      const isOomKill = error instanceof SleepOomKillError;
      const message = getErrorMessage(error);
      const failure = isOomKill ? `${OOM_KILL_TRIGGER} (${message})` : message;

      getImpdLogger('imps')
        .with({ imp: imp.name })
        .warning('sleep failed after firecracker stopped: {failure}', { failure });

      await dropSleepMemory(context, imp.id);

      await updateState(imp, {
        kind: 'stopped',
        unexpected: true,
        trigger: isOomKill ? OOM_KILL_TRIGGER : reason,
        oom: isOomKill,
      });

      throw isOomKill ? new Error(`sleep failed: ${OOM_KILL_TRIGGER}`, { cause: error }) : error;
    }

    context.tracker.endVm(imp.id, handle.vmId);

    keepTouchedBlocks(paths);

    if (booted !== null && (booted.bootReason !== null || (booted.fallback ?? null) !== null)) {
      writeIdentity(imp, paths, { ...booted, bootReason: null, fallback: null });
    }

    const sleepMs = Math.round(context.sleepTiming.now() - started);
    const waited = waitedMs > 0 ? `, waited ${String(waitedMs)}ms for a young guest` : '';

    const slept = await context.sleepMemory.read(imp.id);

    const memFileMib = slept === null ? 0 : readDiskMib(slept.memFile);
    const plugged = pluggedMib === null ? '' : `, ${String(pluggedMib)} MiB plugged`;

    getImpdLogger('imps')
      .with({ imp: imp.name })
      .info(
        'asleep in {sleepMs}ms ({reason}){waited}, ram {ramMib} MiB{plugged}, mem file {memFile} MiB on disk, {timings}',
        {
          sleepMs: String(sleepMs),
          reason,
          waited,
          ramMib: String(ramMib),
          plugged,
          memFile: String(memFileMib),
          timings: formatTimings(timings),
        },
      );

    // the sleep committed the row as sleeping, in the step that moved the memory in place
    const record = await readImpById(context.db, imp.id);

    invariant(record !== undefined, `imp ${imp.id} vanished while it slept`);

    const sleeping = toHeldRecord(imp, record);

    context.inners.forget(imp.id);

    // On ZFS a sleep leaves the new file out of the page cache, so the next
    // wake's handler would read each block cold.
    if (isOnHugePages && slept !== null) {
      context.memoryWarm?.start({
        impID: imp.id,
        name: imp.name,
        memFile: slept.memFile,
        blockList: paths.memTouched,
      });
    }

    return sleeping;
  };

  const sleepImpVm = async (
    imp: HeldRecord,
    reason: string,
    request: SleepRequest,
    youngGuest: YoungGuestWait = ALWAYS_WAIT,
  ): Promise<HeldRecord> => {
    requireTransition(imp.state, 'sleeping', 'sleep');

    const requestedAt = context.sleepTiming.now();
    const paths = context.findPaths(imp.id);
    const handle = findImpHandle(imp);

    if (handle === null) {
      throw new Error(`${formatImpRef(imp)} is running without a VM`);
    }

    // The memory file is written in full before its holes are dug, so no wait
    // or pause starts unless the disk has room for all of it.
    const memFileMib = imp.memoryMib + (await readPluggedMib(context, imp, handle));

    const slept = await context.diskBudget.withRoom(memFileMib * 1024 * 1024, async () => {
      const waitedMs = youngGuest.wait
        ? await waitForGuestAge({
            readUptimeMs: () => context.vms.readGuestUptimeMs(handle),
            minUptimeMs: context.config.sleepMinGuestUptimeMs,
            isWanted: youngGuest.isWanted,
            now: context.sleepTiming.now,
            sleep: context.sleepTiming.sleep,
          })
        : 0;

      if (waitedMs === null) {
        getImpdLogger('imps')
          .with({ imp: imp.name })
          .info('sleep ({reason}) gave way: the imp turned busy', { reason });

        return imp;
      }

      return sleepWithRoom({ imp, paths, handle, reason, waitedMs, requestedAt, request });
    });

    return slept;
  };

  // A guest that runs again keeps its row. One that would neither resume nor stop may hold the disk,
  // so its row goes to error with the VM. One whose VM the capture's undo stopped is a stopped imp.
  const writeCaptureFailure = async (imp: HeldRecord, error: unknown): Promise<void> => {
    const handle = requireHandle(imp);
    const message = getErrorMessage(error).split('\n')[0] ?? '';
    const isSurvivor = error instanceof VmSurvivedError;
    const isAlive = isSurvivor ? false : await context.vms.probeVm(handle);

    if (isAlive) {
      return;
    }

    if (isSurvivor || !context.vms.probeVmGone(imp.id, handle.vmId)) {
      getImpdLogger('imps')
        .with({ imp: imp.name, vmID: handle.vmId })
        .warning('could not confirm VM exit after a failed memory fork: {message}', { message });

      holdSurvivorPool(context, imp, handle);

      await updateState(imp, {
        kind: 'failed',
        survivor: handle.vmId,
        error: isSurvivor
          ? `could not stop: ${message}`
          : `could not confirm VM exit after a failed fork: ${message}`,
      });

      return;
    }

    getImpdLogger('imps')
      .with({ imp: imp.name })
      .warning('its VM stopped after a failed memory fork: {message}', { message });

    await dropSleepMemory(context, imp.id);
    await updateState(imp, { kind: 'stopped', unexpected: true, trigger: 'memory fork' });
  };

  const pausedGuests: PausedGuests = {
    readPlan: (imp, trigger) => {
      const handle = requireHandle(imp);

      return readMemoryCapturePlan(
        {
          hasMemoryCapture: context.vms.traits.hasMemoryCapture,
          identity: context.identity,
          findPaths: context.findPaths,
          readLease: context.guestNetwork.readImpLease,
          readBase: context.sleepMemory.readBase,
        },
        {
          imp,
          handle,
          placement: buildPlacement(imp),
          readPluggedMib: () => readPluggedMib(context, imp, handle),
          readRamMib: () => readSleepRamMib(context, imp),
          readSnapshotMetadata: async () => {
            const metadata = await deps.readSnapshotMetadata?.(dialImpAgent(context.vms, imp));

            return metadata ?? {};
          },
        },
        trigger,
      );
    },
    runHeld: async (imp, work) => {
      const handle = requireHandle(imp);

      try {
        const result = await deps.withSleepSlot(() =>
          context.vms.memoryCapture.runLive(handle, buildPlacement(imp), work),
        );

        // the snapshot reset the guest's vsock connections
        context.inners.forget(imp.id);

        return result;
      } catch (error) {
        await writeCaptureFailure(imp, error);

        throw error;
      }
    },
    writeFailure: writeCaptureFailure,
  };

  return { sleepImpVm, pausedGuests };
}

function setDetached(session: SeenSession): SeenSession {
  return { ...session, attached: false };
}

function readDiskMib(path: string): number {
  try {
    return Math.round((statSync(path).blocks * 512) / 1_048_576);
  } catch {
    return 0;
  }
}

function requireHandle(imp: HeldRecord): VmHandle {
  const handle = findImpHandle(imp);

  invariant(handle !== null, `${formatImpRef(imp)} is running without a VM`);

  return handle;
}
