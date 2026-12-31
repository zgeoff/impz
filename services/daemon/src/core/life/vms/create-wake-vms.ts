import { createLaunchGuard } from './create-launch-guard';
import type { VMsDependencies, WakeVMs } from './types';

export function createWakeVMs(deps: Readonly<VMsDependencies<'wakes'>>): () => WakeVMs {
  const guard = createLaunchGuard({ ...deps, kind: 'wake' });

  // The VMs whose memory limit this process sized to the guest at the launch. The steps of a wake
  // that a restart cut size it again.
  const sized = new Set<string>();

  // the runtime is built after the loads, so each step reads it anew
  return () => {
    const runtime = deps.findRuntime();
    const wakes = runtime.wakes;
    const records = runtime.records;

    const removeVM = async (vmID: string): Promise<void> => {
      await guard.removeVM(vmID);

      sized.delete(vmID);
    };

    return {
      ...wakes,
      launch: (plan, lease, admit) =>
        guard.launch({
          impID: plan.impId,
          vmID: plan.vmId,
          isTemplate: plan.template !== null,
          admit,
          launch: async () => {
            // the memory brings back what the guest held plugged, so the limit allows it first
            if (plan.template === null) {
              await deps.findCalls().limitGuestMemory(plan.impId, plan.vmId, undefined, true);
            }

            sized.add(plan.vmId);

            return wakes.launch(plan, lease);
          },
        }),
      inspect: async (vmID) => {
        const phase = await wakes.inspect(vmID);

        return guard.keepPhase(vmID, phase);
      },
      findVM: (vmID) => {
        const record = records.read(vmID);

        // the record of a stopped VM stays when its removal failed
        return record === null || record.isStopped ? null : { pid: record.pid };
      },

      // A load through a launch that was cut before it ended would find no page handler.
      removeUnfinishedLaunch: async (vmID) => {
        const record = records.read(vmID);

        if (record === null || record.hasLaunched) {
          return false;
        }

        await guard.removeRemains(vmID);

        return true;
      },
      removeRemains: guard.removeRemains,
      liftLimit: async (vm) => {
        await deps.findCalls().limitGuestMemory(vm.impId, vm.vmId);

        wakes.liftLimit(vm);
      },
      applyLimit: async (vm) => {
        if (!sized.has(vm.vmId)) {
          await deps.findCalls().limitGuestMemory(vm.impId, vm.vmId);
        }

        wakes.applyLimit(vm);
      },
      removeVM,
      runForCaller: async (vmID, replacedVM, run) => {
        try {
          return await guard.runForCaller(vmID, replacedVM, run);
        } finally {
          wakes.forgetCgroup(vmID);
          sized.delete(vmID);
        }
      },
    };
  };
}
