import type { VmRuntime } from '../../../vm/runtime/vm-runtime';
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
      runForCaller: (vm, run) =>
        sleeps.runForCaller(vm, async (pid) => {
          sized.add(vm.vmId);

          try {
            return await run(pid);
          } finally {
            sized.delete(vm.vmId);
          }
        }),
      liftLimits: async (vm) => {
        await sizeLimit(vm);

        sleeps.liftLimits(vm);
      },
      applyLimit: async (vm) => {
        await sizeLimit(vm);

        sleeps.applyLimit(vm);
      },
      stop: records.stop,
      probeStopped: (vmID) => records.read(vmID)?.isStopped === true,
      removeRecord: records.remove,
    };
  };
}
