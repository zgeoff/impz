import type { ImpCgroup } from '../backends/firecracker/cpu-cgroups';
import type { GroupIndex } from '../backends/firecracker/create-group-index';
import type { JailUser } from '../backends/firecracker/create-jails';
import type { VmRunner } from '../backends/firecracker/vm-runner';
import { buildFirecrackerHandle } from '../imps-contract/vm-handle';
import type { VmHandle } from '../imps-contract/vm-handle';
import { VmSurvivedError } from '../imps-contract/vm-survived-error';
import type { ImpVmPaths } from '../storage/vm-paths';
import type { Group } from './create-group-finder';
import type { createLaunchSteps } from './create-launch-steps';
import type { VmBoots, VmPlacement } from './vm-runtime';

export interface VmBootsDeps {
  readonly launches: ReturnType<typeof createLaunchSteps>;
  readonly groups: Pick<GroupIndex, 'remove'>;
  readonly findGroup: (handle: VmHandle) => Group | null;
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
  const steps = deps.launches.steps;

  return {
    launch: (plan, admit) =>
      steps.launch(
        {
          vmId: plan.vmId,
          impId: plan.impId,
          firecrackerBin: deps.firecrackerBin,
          cgroup: deps.cgroups.take(plan),
          jail: deps.findJail(plan),
          readOnlyFiles: plan.readOnlyFiles,
          hasPageHandler: false,
          purpose: 'boot',
          netns: plan.netns,
        },
        admit,
      ),
    inspect: (vmID) => steps.inspect(buildFirecrackerHandle(vmID)),
    configure: (vmID, config) => steps.configureBoot(buildFirecrackerHandle(vmID), config),
    resume: (vmID) => steps.resume(buildFirecrackerHandle(vmID)),
    waitForGuest: (vmID) => steps.waitForGuest(buildFirecrackerHandle(vmID), { kind: 'boot' }),
    removeVM: async (vmID) => {
      const handle = buildFirecrackerHandle(vmID);
      const group = deps.findGroup(handle);

      if (group === null) {
        return;
      }

      try {
        await steps.stop(handle, { isGraceful: false });
      } catch (error) {
        throw error instanceof VmSurvivedError
          ? new VmSurvivedError(error.pid, error.message, vmID)
          : error;
      }

      deps.groups.remove(group.paths, group.record);
    },
    buildFailure: (impID, error) => {
      const failure = deps.describeFailure(deps.findVmPaths(impID), error, 'boot');

      return new Error(`boot failed: ${failure.reason}\n${failure.logTail}`, { cause: error });
    },
    runForCaller: async (plan, run) => {
      deps.cgroups.prepare(plan);

      try {
        return await deps.launches.runForCaller(plan.vmId, plan.replacedVM, run);
      } finally {
        deps.cgroups.drop(plan.impId);
      }
    },
  };
}
