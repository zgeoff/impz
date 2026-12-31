import { rmSync } from 'node:fs';
import { formatImpRef } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import type { ChildVmOps } from '../../core/life/boot/build-child-boot';
import { lookAtNewVM } from '../../core/life/match/look-at-running-vms';
import type { MatchDependencies } from '../../core/life/match/types';
import { createPausedGuests } from '../../core/life/sleep/create-paused-guests';
import type { PausedGuests } from '../../core/life/sleep/create-paused-guests';
import { createSleeps } from '../../core/life/sleep/create-sleeps';
import { createStarts } from '../../core/life/start/create-starts';
import type { StartDependencies, Starts } from '../../core/life/start/types';
import { buildStopOperations } from '../../core/life/stop/build-stop-operations';
import type { StopOperations } from '../../core/life/stop/build-stop-operations';
import type { StoredStops } from '../../core/life/stop/create-stored-stops';
import type { ReadSnapshotMetadata } from '../../core/life/stop/types';
import { createWakes } from '../../core/life/wake/create-wakes';
import type { FoundImpFact, ObservedImpFact, WriteWithFact } from '../../core/state/types';
import { commitImpFact } from '../../core/state/write-imp-fact';
import { toHeldRecord } from '../../core/turns/to-held-record';
import type { HeldRecord } from '../../core/turns/types';
import { readImageArtifact } from '../../platform/db/create-image';
import type { ImpRecord } from '../../platform/db/list-imps';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { buildAgentOutdatedApiError } from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { isAgentError } from '../../vm/agent-client/is-agent-error';
import { readSeenSessions } from '../../vm/agent-client/read-seen-sessions';
import type { VmHandle } from '../../vm/imps-contract/vm-handle';
import { checkAdoptedMergeFlag, checkMergeFlag } from './check-merge-flag';
import { findImpHandle } from './find-imp-handle';
import { holdSurvivorPool } from './hold-survivor-pool';
import type { ImpContext } from './imp-context';
import { startCounting } from './read-running-imp-usage';
import { updateLockedImpState } from './update-locked-imp-state';

export interface ImpVmOps extends ChildVmOps, Pick<Starts, 'startNewImp'>, StopOperations {
  readonly observeStop: (
    imp: ImpRecord,
    recovering: boolean,
    trigger?: string,
  ) => Promise<ObservedImpFact>;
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

  readonly fitGuest: (imp: HeldRecord) => Promise<void>;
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

  // The artifact loses its tag and the imp's hold in the write, so retention takes it. The imp's
  // snapshot folder goes now, with the record of the blocks its page handler served.
  const prepareMemoryDrop = async (
    impID: string,
    keptTemplateID?: string,
  ): Promise<WriteWithFact> => {
    const write = await context.sleepMemory.prepareDrop(impID, keptTemplateID);

    rmSync(context.findPaths(impID).snapshotDir, { recursive: true, force: true });

    return write;
  };

  const dropMemory = async (impID: string, keptTemplateID?: string): Promise<void> => {
    const write = await prepareMemoryDrop(impID, keptTemplateID);

    await withImpTransaction(context.db, write);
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

    await dropMemory(imp.id);

    return finishStop(imp, trigger);
  };

  const startMeasuring = async (imp: HeldRecord, handle: VmHandle): Promise<void> => {
    await startCounting(context, imp, handle);
    await lookAtNewVM(context, imp.id, handle);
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
    dropMemory: (impID, kept) => dropMemory(impID, kept?.artifactId),
    prepareMemoryDrop: (impID) => prepareMemoryDrop(impID),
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
    stopVM: (imp) => stopImpGroup(imp, false),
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

  const wakes = createWakes({
    ...context,
    ...startCalls,
    startFallback: starts.startFallback,
    writeFallback: starts.writeFallback,
    growGuestDisk,
  });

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
    observeStop,
    ...buildStopOperations(sleeps, stored),
    pausedGuests: createPausedGuests({ ...sleepDeps, runInSlot: sleeps.runInSlot }),
    requireRunningImp: starts.startImp,
    fitGuest,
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
