import { toSettledResult } from '@zgeoff/std';
import { createMarks } from '../../../platform/process/create-marks';
import type { VmRuntime, VmSleeps } from '../../../vm/runtime/vm-runtime';
import type { LaunchCalls, SleepVMs } from './types';

interface SleepVMsDependencies {
  readonly findRuntime: () => Pick<VmRuntime, 'records' | 'sleeps'>;
  readonly findCalls: () => Pick<LaunchCalls, 'limitGuestMemory'>;
}

export function createSleepVMs(deps: Readonly<SleepVMsDependencies>): () => SleepVMs {
  // The VMs of the sleeps whose caller waits, whose memory limit already allows what the guest
  // holds. The steps of a sleep that a restart cut size it again.
  const sized = new Set<string>();

  const sizeLimit = async (vm: Parameters<SleepVMs['applyLimit']>[0]): Promise<void> => {
    if (!sized.has(vm.vmId)) {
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
      runForCaller: async (vm, run) => {
        const pid = sleeps.requireProcess(vm.vmId);

        sleeps.setupCgroup(vm);
        sized.add(vm.vmId);

        try {
          return await run(pid);
        } finally {
          sleeps.forgetCgroup(vm.vmId);
          sized.delete(vm.vmId);
        }
      },
      liftLimits: async (vm) => {
        await sizeLimit(vm);

        sleeps.liftLimits(vm);
      },
      applyLimit: async (vm) => {
        await sizeLimit(vm);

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
