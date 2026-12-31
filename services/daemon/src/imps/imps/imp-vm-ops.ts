import { formatImpRef } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import { requireHeldClaim } from '../../core/claims/require-held-claim';
import type { ChildVmOps } from '../../core/life/boot/build-child-boot';
import { writeIdentity } from '../../core/life/boot/write-boot-identity';
import { createStarts } from '../../core/life/start/create-starts';
import type { Starts } from '../../core/life/start/create-starts';
import { buildStopOperations } from '../../core/life/stop/build-stop-operations';
import type { StopOperations } from '../../core/life/stop/build-stop-operations';
import type { StoredStops } from '../../core/life/stop/create-stored-stops';
import type { ReadSnapshotMetadata } from '../../core/life/stop/types';
import type { ObservedImpFact, WriteWithFact } from '../../core/state/types';
import { commitImpFact } from '../../core/state/write-imp-fact';
import { toHeldRecord } from '../../core/turns/to-held-record';
import type { HeldRecord } from '../../core/turns/types';
import type { ImpRecord } from '../../platform/db/list-imps';
import { buildAgentOutdatedApiError } from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { createSemaphore } from '../../platform/process/semaphore';
import { isAgentError } from '../../vm/agent-client/is-agent-error';
import { checkMergeFlag } from './check-merge-flag';
import { dropSleepMemory } from './drop-sleep-memory';
import { findImpHandle } from './find-imp-handle';
import { holdSurvivorPool } from './hold-survivor-pool';
import type { ImpContext } from './imp-context';
import { makeSleepImpVm } from './make-sleep-imp-vm';
import type { PausedGuests, YoungGuestWait } from './make-sleep-imp-vm';
import { makeWakeImpVm } from './make-wake-imp-vm';
import { startCounting } from './read-running-imp-usage';
import { updateLockedImpState } from './update-locked-imp-state';

// Each snapshot write puts the whole memory file through the page cache, so
// only a few run at once.
const SLEEP_CONCURRENCY = 2;

// A wake reads its memory file in; past a few at once they slow each other
// more than they gain.
const WAKE_CONCURRENCY = 4;

export interface ImpVmOps
  extends ChildVmOps, Pick<Starts, 'startNewImp'>, StopOperations<YoungGuestWait> {
  readonly observeStop: (
    imp: ImpRecord,
    recovering: boolean,
    trigger?: string,
  ) => Promise<ObservedImpFact>;
  readonly holdSurvivor: (source: ImpRecord) => void;
  readonly updateState: (
    imp: HeldRecord,
    change: Readonly<ObservedImpFact>,
    writeAlso?: WriteWithFact,
  ) => Promise<HeldRecord>;

  readonly requireRunningImp: (imp: HeldRecord) => Promise<HeldRecord>;

  readonly fitGuest: (imp: HeldRecord) => Promise<void>;
  readonly pausedGuests: PausedGuests;

  readonly withSleepSlot: <T>(task: () => Promise<T>) => Promise<T>;

  readonly stopVmStarts: () => void;
}

export function createImpVmOps(
  context: ImpContext,
  stored: StoredStops,
  readSnapshotMetadata?: ReadSnapshotMetadata,
): ImpVmOps {
  const sleepSlots = createSemaphore(SLEEP_CONCURRENCY);

  // A wake that falls back to a template boot holds its wake slot while it
  // waits for a template slot, so the two pools stay apart.
  const wakeSlots = createSemaphore(WAKE_CONCURRENCY);
  let isStopping = false;

  const updateState = async (
    imp: HeldRecord,
    change: Readonly<ObservedImpFact>,
    writeAlso?: WriteWithFact,
  ): Promise<HeldRecord> => {
    if (
      change.kind === 'stopped' ||
      change.kind === 'survivor-exited' ||
      (change.kind === 'failed' && change.survivor === null)
    ) {
      context.faults.sampleKernelFault(imp);
    }

    const fact = context.faults.readVMEndFact(imp, change);

    const updated = await updateLockedImpState(context.db, imp, fact, writeAlso);

    context.faults.forgetEnd(imp.id);

    if (imp.vmId !== null && imp.vmId !== updated.vmId) {
      context.tracker.endVm(imp.id, imp.vmId);
    }

    if (updated.state !== 'running') {
      context.inners.forget(imp.id);
    }

    return updated;
  };

  const stopImpGroup = async (imp: ImpRecord, isGraceful: boolean): Promise<void> => {
    const handle = findImpHandle(imp);

    if (handle !== null) {
      await context.vms.stopVm(handle, { isGraceful });
    }
  };

  const observeStop = async (
    imp: ImpRecord,
    recovering: boolean,
    trigger?: string,
  ): Promise<ObservedImpFact> => {
    if (recovering) {
      context.faults.rememberStartup(imp);
      context.faults.sampleKernelFault(imp);
    }

    await context.memoryWarm?.stop(imp.id, 'stopped');

    try {
      await stopImpGroup(imp, trigger === undefined);
    } catch (error) {
      holdSurvivorPool(context, imp, findImpHandle(imp));

      context.inners.forget(imp.id);

      const message = `could not stop: ${getErrorMessage(error)}`;

      return { kind: 'failed', survivor: imp.vmId, error: message };
    }

    await dropSleepMemory(context, imp.id);

    return finishStop(imp, trigger);
  };

  const starts = createStarts({
    ...context,
    isStopping: () => isStopping,
    stopVM: (imp) => stopImpGroup(imp, false),
    dropMemory: (impID) => dropSleepMemory(context, impID),
    holdSurvivor: (imp, vmID, pages) => {
      holdSurvivorPool(context, imp, findImpHandle({ vmId: vmID }), pages);
    },
    observeGuest: async (imp, handle) => {
      await startCounting(context, imp, handle);
      await checkMergeFlag(context, imp, handle);
    },
    updateState,
  });

  const finishStop = async (imp: ImpRecord, trigger?: string) => {
    await context.cgroups.remove(imp.id);

    context.faults.sampleKernelFault(imp);

    const fact = context.faults.readVMEndFact(imp, {
      kind: 'stopped',
      ...(trigger !== undefined && { trigger }),
    });

    if (imp.vmId !== null) {
      context.tracker.endVm(imp.id, imp.vmId);
    }

    context.inners.forget(imp.id);

    return fact;
  };

  const sleeps = makeSleepImpVm({
    context,
    readSnapshotMetadata,
    updateState,
    writeIdentity,
    withSleepSlot: sleepSlots.run,
  });

  const fitGuest = async (imp: HeldRecord): Promise<void> => {
    try {
      const handle = findImpHandle(imp);

      if (handle === null) {
        throw new Error(`${formatImpRef(imp)} has no VM to grow into its disk`);
      }

      await context.vms.growDisk(handle, imp.diskBytes);
    } catch (error) {
      const message = getErrorMessage(error);

      getImpdLogger('imps')
        .with({ imp: imp.name })
        .warning('the guest did not grow into its disk: {message}', { message });

      if (isAgentError(error, 'AGENT_OUTDATED')) {
        throw buildAgentOutdatedApiError(
          "the disk grew, but the imp's agent is too old to grow its filesystem while it runs; its next boot does (stop and start the imp)",
        );
      }

      throw new ImpdError('INTERNAL_SERVER_ERROR', {
        message: `the disk grew, but the guest did not grow its filesystem (its next wake or boot does): ${message}`,
        cause: error,
      });
    }
  };

  const growGuestDisk = async (imp: HeldRecord) => {
    await fitGuest(imp);

    const updated = await commitImpFact(context.db, imp, { kind: 'disk-fitted', vmID: imp.vmId });

    invariant(updated);

    return toHeldRecord(imp, updated);
  };

  const startWake = makeWakeImpVm({
    context,
    isStopping: () => isStopping,
    updateState,
    writeIdentity,
    startFallback: starts.startFallback,
    writeFallback: starts.writeFallback,
    growGuestDisk,
  });

  // the wake checks for a stop first, so a wake still waiting for its slot
  // when impd stops leaves its snapshot untouched
  const wakeImpVm = (imp: HeldRecord): Promise<HeldRecord> => wakeSlots.run(() => startWake(imp));

  const requireRunningImp = async (imp: HeldRecord): Promise<HeldRecord> => {
    await requireHeldClaim(context.db, imp, 'run');

    if (imp.state === 'running') {
      return imp;
    }

    if (imp.state === 'sleeping') {
      return wakeImpVm(imp);
    }

    return starts.startImp(imp);
  };

  return {
    holdChildVm: (imp, handle) => {
      holdSurvivorPool(context, imp, handle);
    },
    haltForRestore: async (imp) => {
      await context.memoryWarm?.stop(imp.id, 'stopped');

      await stopImpGroup(imp, false);

      return finishStop(imp, 'restore');
    },
    prepareChildBoot: starts.prepareChildBoot,
    finishChildBoot: starts.finishChildBoot,
    holdSurvivor: (source) => {
      holdSurvivorPool(context, source, findImpHandle(source));
    },
    updateState,
    startNewImp: starts.startNewImp,
    observeStop,
    ...buildStopOperations({ sleepImpVm: sleeps.sleepImpVm }, stored),
    pausedGuests: sleeps.pausedGuests,
    requireRunningImp,
    fitGuest,
    withSleepSlot: sleepSlots.run,
    stopVmStarts: () => {
      isStopping = true;
    },
  };
}
