import { findImpHandle } from '../drivers/vm/find-imp-handle';
import type { VmHandle } from '../drivers/vm/vm-handle';
import type { FoundImpFact, ObservedImpFact, WriteWithFact } from '../state/types';
import { updateLockedImpState } from '../state/update-locked-imp-state';
import type { HeldRecord } from '../turns/types';
import type { ChildVmOps } from './boot/types';
import type { ParkedWork } from './collect-parked-work';
import type { LifeContext } from './create-life-context';
import type { LifeOperations } from './create-life-operations';
import { growGuestDisk } from './grow/grow-guest-disk';
import { lookAtNewVM } from './match/look-at-running-vms';
import type { MatchDependencies } from './match/types';
import { createPausedGuests } from './sleep/create-paused-guests';
import type { PausedGuests } from './sleep/create-paused-guests';
import { createSleeps } from './sleep/create-sleeps';
import { readSeenSessions } from './sleep/read-seen-sessions';
import { checkAdoptedMergeFlag, checkMergeFlag } from './start/check-merge-flag';
import { createStarts } from './start/create-starts';
import { holdSurvivorPool } from './start/hold-survivor-pool';
import type { StartDependencies, Starts } from './start/types';
import { buildStopOperations } from './stop/build-stop-operations';
import type { StopOperations } from './stop/build-stop-operations';
import type { VMStops } from './stop/create-vm-stops';
import type { ReadSnapshotMetadata } from './stop/types';
import { createWakes } from './wake/create-wakes';

export interface ImpVmOpsDeps
  extends
    LifeContext,
    Pick<
      LifeOperations,
      'boots' | 'drops' | 'loads' | 'memoryCapture' | 'saves' | 'storedStops' | 'vmStops'
    >,
    Pick<StartDependencies, 'readImage' | 'templates'> {
  readonly listParked: () => readonly ParkedWork[];
  readonly readPartMetadata: ReadSnapshotMetadata;
}

export interface ImpVmOps extends ChildVmOps, Pick<Starts, 'startNewImp'>, StopOperations {
  readonly observeStop: VMStops['observeStop'];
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

// What an imp's VM does under its imp's turn: a start, a sleep, a wake and a stop
export function createImpVmOps(context: Readonly<ImpVmOpsDeps>): ImpVmOps {
  let isStopping = false;
  const drops = context.drops;
  const stops = context.vmStops;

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
    readImage: context.readImage,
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
        () => context.readLegacySessions(handle.vmId) ?? [],
      ),
    readSnapshotMetadata: (handle: VmHandle) =>
      context.readPartMetadata(context.vms.dialAgent(handle)),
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
    ...buildStopOperations(sleeps, context.storedStops),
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
  faults: Pick<LifeContext['faults'], 'readVMEndFact' | 'sampleKernelFault'>,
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
