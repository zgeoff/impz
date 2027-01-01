import { findImpHandle } from '../../core/drivers/vm/find-imp-handle';
import type { VmHandle } from '../../core/drivers/vm/vm-handle';
import type { ChildVmOps } from '../../core/life/boot/build-child-boot';
import { growGuestDisk } from '../../core/life/grow/grow-guest-disk';
import { lookAtNewVM } from '../../core/life/match/look-at-running-vms';
import type { MatchDependencies } from '../../core/life/match/types';
import { createMemoryDrops } from '../../core/life/saved-memory/create-memory-drops';
import { createPausedGuests } from '../../core/life/sleep/create-paused-guests';
import type { PausedGuests } from '../../core/life/sleep/create-paused-guests';
import { createSleeps } from '../../core/life/sleep/create-sleeps';
import { readSeenSessions } from '../../core/life/sleep/read-seen-sessions';
import { createStarts } from '../../core/life/start/create-starts';
import { holdSurvivorPool } from '../../core/life/start/hold-survivor-pool';
import type { StartDependencies, Starts } from '../../core/life/start/types';
import { buildStopOperations } from '../../core/life/stop/build-stop-operations';
import type { StopOperations } from '../../core/life/stop/build-stop-operations';
import type { StoredStops } from '../../core/life/stop/create-stored-stops';
import { createVMStops } from '../../core/life/stop/create-vm-stops';
import type { VMStops } from '../../core/life/stop/create-vm-stops';
import type { ReadSnapshotMetadata } from '../../core/life/stop/types';
import { createWakes } from '../../core/life/wake/create-wakes';
import type { FoundImpFact, ObservedImpFact, WriteWithFact } from '../../core/state/types';
import type { HeldRecord } from '../../core/turns/types';
import type { ImpRecord } from '../../platform/db/list-imps';
import { readImageArtifact } from '../../services/images/storage/create-image';
import { checkAdoptedMergeFlag, checkMergeFlag } from './check-merge-flag';
import type { ImpContext } from './imp-context';
import { updateLockedImpState } from './update-locked-imp-state';

export interface ImpVmOps extends ChildVmOps, Pick<Starts, 'startNewImp'>, StopOperations {
  readonly observeStop: VMStops['observeStop'];
  readonly holdSurvivor: (source: ImpRecord) => void;
  readonly updateState: (
    imp: HeldRecord,
    change: Readonly<FoundImpFact | ObservedImpFact>,
    writeAlso?: WriteWithFact,
  ) => Promise<HeldRecord>;

  // what the match of the imps after a restart asks of them
  readonly matchCalls: Pick<
    MatchDependencies,
    'checkAdoptedMerge' | 'holdSurvivor' | 'prepareMemoryDrop' | 'startCounting' | 'updateState'
  >;

  readonly requireRunningImp: (imp: HeldRecord) => Promise<HeldRecord>;

  readonly pausedGuests: PausedGuests;

  readonly stopVmStarts: () => void;
}

export function createImpVmOps(
  context: ImpContext,
  stored: StoredStops,
  readSnapshotMetadata?: ReadSnapshotMetadata,
): ImpVmOps {
  let isStopping = false;

  const updateState = async (
    imp: HeldRecord,
    change: Readonly<FoundImpFact | ObservedImpFact>,
    writeAlso?: WriteWithFact,
  ): Promise<HeldRecord> => {
    // a fact that impd found out brings the kernel fault that it was read with
    const fact = isFoundFact(change) ? change : readFaultedFact(context.faults, imp, change);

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

  const drops = createMemoryDrops(context);

  const holdSurvivor = (imp: ImpRecord): void => {
    holdSurvivorPool(context, imp, findImpHandle(imp));
  };

  const stops = createVMStops({ ...context, dropMemory: drops.dropMemory, holdSurvivor });

  const startMeasuring = async (imp: HeldRecord, handle: VmHandle): Promise<void> => {
    await lookAtNewVM(context, imp.id, handle);

    await context.usage.startCounting(imp, handle.vmId);
  };

  // what a boot and a wake both ask of the imps
  const startCalls: Pick<
    StartDependencies,
    | 'dropMemory'
    | 'holdSurvivor'
    | 'isStopping'
    | 'observeGuest'
    | 'prepareMemoryDrop'
    | 'readImage'
    | 'updateState'
  > = {
    isStopping: () => isStopping,
    readImage: (filesID) => readImageArtifact(context.db, filesID),
    dropMemory: (impID, kept) => drops.dropMemory(impID, kept?.artifactId),
    prepareMemoryDrop: (impID) => drops.prepareMemoryDrop(impID),
    holdSurvivor: (imp, vmID, pages) => {
      holdSurvivorPool(context, imp, findImpHandle({ vmId: vmID }), pages);
    },
    observeGuest: async (imp, handle) => {
      await startMeasuring(imp, handle);
      await checkMergeFlag(context, imp, handle);
    },
    updateState,
  };

  const starts = createStarts({
    ...context,
    ...startCalls,
    wakeImp: (imp) => wakes.wakeImp(imp),
    stopVM: stops.stopVM,
  });

  const sleepDeps = {
    ...context,
    ...startCalls,
    readSessions: (handle: VmHandle) =>
      readSeenSessions(
        context.vms.dialAgent(handle),
        context.now,
        () => context.readLegacySessions?.(handle.vmId) ?? [],
      ),
    readSnapshotMetadata: (handle: VmHandle) =>
      readSnapshotMetadata?.(context.vms.dialAgent(handle)) ?? Promise.resolve(undefined),
  };

  const sleeps = createSleeps(sleepDeps);

  const wakes = createWakes({
    ...context,
    ...startCalls,
    startFallback: starts.startFallback,
    writeFallback: starts.writeFallback,
    growGuestDisk: (imp) => growGuestDisk(context, imp),
  });

  return {
    holdChildVm: (imp, handle) => {
      holdSurvivorPool(context, imp, handle);
    },
    haltForRestore: stops.haltForRestore,
    prepareChildBoot: starts.prepareChildBoot,
    finishChildBoot: starts.finishChildBoot,
    holdSurvivor,
    matchCalls: {
      prepareMemoryDrop: startCalls.prepareMemoryDrop,
      holdSurvivor: (imp, vmID) => {
        holdSurvivorPool(context, imp, findImpHandle({ vmId: vmID }));
      },
      startCounting: startMeasuring,
      checkAdoptedMerge: (imp, handle) => checkAdoptedMergeFlag(context, imp, handle),
      updateState,
    },
    updateState,
    startNewImp: starts.startNewImp,
    observeStop: stops.observeStop,
    ...buildStopOperations(sleeps, stored),
    pausedGuests: createPausedGuests({ ...sleepDeps, runInSlot: sleeps.runInSlot }),
    requireRunningImp: starts.startImp,
    stopVmStarts: () => {
      isStopping = true;
    },
  };
}

function isFoundFact(change: FoundImpFact | ObservedImpFact): change is FoundImpFact {
  return (
    change.kind === 'memory-spent' ||
    change.kind === 'sleeping' ||
    (change.kind === 'stopped' && change.how !== undefined)
  );
}

function readFaultedFact(
  faults: Pick<ImpContext['faults'], 'readVMEndFact' | 'sampleKernelFault'>,
  imp: HeldRecord,
  change: ObservedImpFact,
): ObservedImpFact {
  if (
    change.kind === 'stopped' ||
    change.kind === 'survivor-exited' ||
    (change.kind === 'failed' && change.survivor === null)
  ) {
    faults.sampleKernelFault(imp);
  }

  return faults.readVMEndFact(imp, change);
}
