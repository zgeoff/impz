import type { ImpCgroup } from '../backends/firecracker/cpu-cgroups';
import type { JailUser } from '../backends/firecracker/create-jails';
import type { VmRunner } from '../backends/firecracker/vm-runner';
import { buildFirecrackerHandle } from '../imps-contract/vm-handle';
import type { ImpVmPaths } from '../storage/vm-paths';
import type { VmBoots, VmPlacement } from './vm-runtime';
import type { VmSteps } from './vm-steps';

interface VmBootsDeps {
  readonly steps: VmSteps;
  readonly firecrackerBin: string;
  readonly findVmPaths: (impId: string) => ImpVmPaths;
  readonly findJail: (placement: VmPlacement) => JailUser | null;
  readonly describeFailure: VmRunner['describeFailure'];

  // the cgroup that a launch takes: the one prepared for it, or a new one
  readonly cgroups: {
    readonly prepare: (placement: VmPlacement) => void;
    readonly take: (placement: VmPlacement) => ImpCgroup | null;
    readonly drop: (impId: string) => void;
  };
}

export function createVmBoots(deps: Readonly<VmBootsDeps>): VmBoots {
  const steps = deps.steps;

  return {
    launch: async (plan) => {
      const timings = await steps.launch({
        vmId: plan.vmId,
        impId: plan.impId,
        firecrackerBin: deps.firecrackerBin,
        cgroup: deps.cgroups.take(plan),
        jail: deps.findJail(plan),
        readOnlyFiles: plan.readOnlyFiles,
        hasPageHandler: false,
        purpose: 'boot',
        netns: plan.netns,
      });

      return timings;
    },
    inspect: (vmID) => steps.inspect(buildFirecrackerHandle(vmID)),
    configure: (vmID, config) => steps.configureBoot(buildFirecrackerHandle(vmID), config),
    resume: (vmID) => steps.resume(buildFirecrackerHandle(vmID)),
    waitForGuest: (vmID) => steps.waitForGuest(buildFirecrackerHandle(vmID), { kind: 'boot' }),
    buildFailure: (impID, error) => {
      const failure = deps.describeFailure(deps.findVmPaths(impID), error, 'boot');

      return new Error(`boot failed: ${failure.reason}\n${failure.logTail}`, { cause: error });
    },
    runForCaller: async (placement, run) => {
      deps.cgroups.prepare(placement);

      try {
        return await run();
      } finally {
        deps.cgroups.drop(placement.impId);
      }
    },
  };
}
