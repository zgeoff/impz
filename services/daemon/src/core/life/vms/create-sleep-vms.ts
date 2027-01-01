import { toSettledResult } from '@zgeoff/std';
import { createMarks } from '../../../platform/process/create-marks';
import type { VmDriver, VmSleeps } from '../../drivers/vm/types';
import type { LaunchCalls, SleepVMs } from './types';

interface SleepVMsDependencies {
  readonly findRuntime: () => Pick<VmDriver, 'records' | 'sleeps'>;
  readonly findCalls: () => Pick<LaunchCalls, 'limitGuestMemory'>;
}

export function createSleepVMs(deps: Readonly<SleepVMsDependencies>): () => SleepVMs {
  const sizeLimit = async (...[vm, isLive]: Parameters<SleepVMs['applyLimit']>): Promise<void> => {
    if (!isLive) {
      await deps.findCalls().limitGuestMemory(vm.impId, vm.vmId, vm.pluggedMib ?? undefined);
    }
  };

  // the runtime is built after the saves, so each step reads it anew
  return () => {
    const runtime = deps.findRuntime();
    const sleeps = runtime.sleeps;
    const records = runtime.records;

    return {
      ...sleeps,
      liftLimits: async (vm, isLive) => {
        await sizeLimit(vm, isLive);

        sleeps.liftLimits(vm);
      },
      applyLimit: async (vm, isLive) => {
        await sizeLimit(vm, isLive);

        sleeps.applyLimit(vm);
      },
      copyMemoryBase: (vm, target, base) => copyMemoryBase(sleeps, vm, target, base),
      stop: records.stop,
      probeStopped: (vmID) => records.read(vmID)?.isStopped === true,
      removeRecord: records.remove,
    };
  };
}

// The copy is safe while the guest runs, because the guest never writes into the file it maps. One
// that fails costs only time: the snapshot is then a full one.
async function copyMemoryBase(
  sleeps: Pick<VmSleeps, 'createMemoryFiles' | 'useMemoryBase'>,
  ...[vm, target, base]: Parameters<SleepVMs['copyMemoryBase']>
): ReturnType<SleepVMs['copyMemoryBase']> {
  const timer = createMarks();

  const plan = await sleeps.createMemoryFiles(vm, target, base);

  if (base === null || !plan.isOnBase) {
    return { snapshotType: plan.type, timings: {} };
  }

  const copied = await toSettledResult(Promise.try(base.clone));

  if (copied.status === 'rejected') {
    timer.setMark('copyBaseFailed');

    return { snapshotType: 'Full', timings: timer.marks };
  }

  sleeps.useMemoryBase(target);
  timer.setMark('copyBase');

  return { snapshotType: 'Diff', timings: timer.marks };
}
