import { statSync } from 'node:fs';
import { formatImpRef } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import { readImpById } from '../../platform/db/list-imps';
import { requireTransition } from '../../platform/db/require-transition';
import type { ImpStateChange } from '../../platform/db/update-imp-state';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { toSeenSessions } from '../../vm/agent-client/seen-session';
import type { SeenSession } from '../../vm/agent-client/seen-session';
import { sendActivity } from '../../vm/agent-client/send-agent-request';
import { sendServicesList } from '../../vm/agent-client/send-services-list';
import { SleepOomKillError } from '../../vm/imps-contract/sleep-oom-kill-error';
import type { VmHandle } from '../../vm/imps-contract/vm-handle';
import { VmSurvivedError } from '../../vm/imps-contract/vm-survived-error';
import { shrinkGuest } from '../../vm/memory/shrink-guest';
import { dropTouchedBlocks, keepTouchedBlocks } from '../../vm/runtime';
import { buildSnapshotIdentity, encodeSnapshotMeta } from '../../vm/sleep/snapshot-meta';
import { readVmIdentity } from '../../vm/sleep/vm-identity';
import type { VmIdentity } from '../../vm/sleep/vm-identity';
import { waitForGuestAge } from '../../vm/sleep/wait-for-guest-age';
import type { ImpPaths } from '../../vm/storage/build-imp-paths';
import { buildPlacement } from './build-placement';
import { dialImpAgent } from './dial-imp-agent';
import { dropSleepMemory } from './drop-sleep-memory';
import { findImpHandle } from './find-imp-handle';
import { formatTimings } from './format-timings';
import type { ImpContext } from './imp-context';
import { toLockedImp } from './imp-lock';
import type { LockedImp } from './imp-lock';
import { OOM_KILL_TRIGGER } from './oom-kill-trigger';

const SLEEP_SHRINK_LIMIT_MS = 2000;
const SERVICES_FOR_SLEEP_MS = 1000;

export type YoungGuestWait =
  | { readonly wait: false }
  | { readonly wait: true; readonly isWanted: () => Promise<boolean> };

const ALWAYS_WAIT: YoungGuestWait = {
  wait: true,
  isWanted: () => Promise.resolve(true),
};

interface SleepDeps {
  readonly context: ImpContext;
  readonly updateState: (imp: LockedImp, change: Readonly<ImpStateChange>) => Promise<LockedImp>;
  readonly writeIdentity: (imp: LockedImp, paths: ImpPaths, identity: VmIdentity) => void;

  readonly withSleepSlot: <T>(task: () => Promise<T>) => Promise<T>;
}

interface SleepWithRoomOptions {
  readonly imp: LockedImp;
  readonly paths: ImpPaths;
  readonly handle: VmHandle;
  readonly reason: string;
  readonly waitedMs: number;
  readonly requestedAt: number;
}

export function makeSleepImpVm(
  deps: SleepDeps,
): (imp: LockedImp, reason: string, youngGuest?: YoungGuestWait) => Promise<LockedImp> {
  const context = deps.context;
  const updateState = deps.updateState;
  const writeIdentity = deps.writeIdentity;

  const readSessionsForSleep = async (imp: LockedImp) => {
    const seen = await sendActivity(dialImpAgent(context.vms, imp)).then(
      (activity) => toSeenSessions(activity.sessions, new Date()),
      () => context.sessions.read(imp.id) ?? [],
    );

    return seen.map((session) => setDetached(session));
  };

  const shrinkForSleep = async (imp: LockedImp, handle: VmHandle): Promise<number | null> => {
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

      return readPluggedMib(imp, handle);
    }
  };

  const readPluggedMib = async (imp: LockedImp, handle: VmHandle): Promise<number> => {
    const hotplug = context.vms.hotplug;

    if (imp.maxMemoryMib <= imp.memoryMib || hotplug === null) {
      return 0;
    }

    try {
      const memory = await hotplug.readGuestMemory(handle);

      return Math.max(memory.pluggedMib, memory.requestedMib);
    } catch {
      return imp.maxMemoryMib - imp.memoryMib;
    }
  };

  // With IMP_KSM a sleep records the unshared size instead of the Pss, since a wake splits what KSM
  // merged.
  const readSleepRamMib = async (imp: LockedImp): Promise<number | null> => {
    const handle = findImpHandle(imp);

    if (handle === null) {
      return null;
    }

    if (context.config.ksm !== null) {
      return context.host.readUnsharedRamMib(handle);
    }

    const ram = await context.host.readVmRam(handle);

    return ram?.ramMib ?? null;
  };

  const sleepWithRoom = async (options: SleepWithRoomOptions): Promise<LockedImp> => {
    const imp = options.imp;
    const paths = options.paths;
    const handle = options.handle;
    const reason = options.reason;
    const waitedMs = options.waitedMs;

    const pluggedMib = await shrinkForSleep(imp, handle);
    const sleepRamMib = await readSleepRamMib(imp);

    const ramMib = sleepRamMib ?? 0;

    const sessions = await readSessionsForSleep(imp);

    const services = await sendServicesList(
      dialImpAgent(context.vms, imp),
      SERVICES_FOR_SLEEP_MS,
    ).catch(() => null);

    const started = context.sleepTiming.now();

    dropTouchedBlocks(paths);

    const base = await context.sleepMemory.readBase(imp.id);

    const booted = readVmIdentity(paths);
    const isOnHugePages = booted?.hugePages === '2M';

    const timestamped = encodeSnapshotMeta({
      ...buildSnapshotIdentity(booted, context.identity),
      createdAt: 0,
      memoryMib: imp.memoryMib,
      ramMib,
      ...(pluggedMib !== null && pluggedMib > 0 && { pluggedMib }),
      sessions,
      ...(services !== null && { services }),
    });

    const { createdAt: _createdAt, ...meta } = timestamped;
    let timings: Readonly<Record<string, number>>;

    try {
      // A sleep that a restart cut and recover() finished never reaches the lines below: it keeps no
      // touched-block list, starts no memory warm-up and logs nothing, so its next wake on huge
      // pages reads cold.
      timings = await deps.withSleepSlot(() =>
        context.vms.sleepVm(handle, {
          ...buildPlacement(imp),
          ...(base !== null && {
            base: { artifactId: base.artifact.id, storageKey: base.artifact.storageKey },
          }),
          ...(pluggedMib !== null && { pluggedMib }),
          commit: { trigger: reason, prepareMs: Math.round(started - options.requestedAt), meta },
        }),
      );
    } catch (error) {
      // a VM that neither resumed nor stopped may hold the disk, so the imp goes to error with it
      if (error instanceof VmSurvivedError) {
        const message = error.message.split('\n')[0] ?? '';

        getImpdLogger('imps')
          .with({ imp: imp.name })
          .warning('could not stop the VM after a failed sleep: {message}', { message });

        await updateState(imp, {
          reason: 'failed',
          state: 'error',
          vmId: error.vmId,
          error: `could not stop: ${message}`,
        });

        throw error;
      }

      const isAlive = await context.vms.probeVm(handle);

      if (isAlive) {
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

      context.admission.release(imp.id);

      await updateState(imp, {
        reason: 'stopped',
        detail: { trigger: isOomKill ? OOM_KILL_TRIGGER : reason },
        state: 'stopped',
        vmId: null,
        ...(isOomKill && { error: OOM_KILL_TRIGGER }),
      });

      throw isOomKill ? new Error(`sleep failed: ${OOM_KILL_TRIGGER}`, { cause: error }) : error;
    }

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

    context.admission.release(imp.id);

    // the sleep committed the row as sleeping, in the step that moved the memory in place
    const record = await readImpById(context.db, imp.id);

    invariant(record !== undefined, `imp ${imp.id} vanished while it slept`);

    const sleeping = toLockedImp(imp, record);

    context.sessions.forget(imp.id);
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
    imp: LockedImp,
    reason: string,
    youngGuest: YoungGuestWait = ALWAYS_WAIT,
  ): Promise<LockedImp> => {
    requireTransition(imp.state, 'sleeping', 'sleep');

    const requestedAt = context.sleepTiming.now();
    const paths = context.findPaths(imp.id);
    const handle = findImpHandle(imp);

    if (handle === null) {
      throw new Error(`${formatImpRef(imp)} is running without a VM`);
    }

    // The memory file is written in full before its holes are dug, so no wait
    // or pause starts unless the disk has room for all of it.
    const memFileMib = imp.memoryMib + (await readPluggedMib(imp, handle));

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

      return sleepWithRoom({ imp, paths, handle, reason, waitedMs, requestedAt });
    });

    return slept;
  };

  return sleepImpVm;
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
