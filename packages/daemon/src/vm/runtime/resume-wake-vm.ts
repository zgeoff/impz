import { buildFirecrackerHandle } from '../imps-contract/vm-handle';
import type { ImpVmPaths } from '../storage/vm-paths';
import { pickForkWakePlan } from './pick-fork-wake-plan';
import type { VmSteps } from './vm-steps';
import type { WakeParams } from './wake-params';

interface ResumeDeps {
  readonly steps: Pick<VmSteps, 'resume'>;
  readonly findVmPaths: (impId: string) => ImpVmPaths;
}

// Resumes the woken guest. The memory of a fork names the source's disk, so the drive goes to the
// imp's own on every run of the step, which a rerun after a cut patches again.
export function resumeWakeVm(deps: Readonly<ResumeDeps>, params: WakeParams): Promise<void> {
  const fork = pickForkWakePlan(params, deps.findVmPaths(params.impId));

  return deps.steps.resume(buildFirecrackerHandle(params.vmId), fork.resume);
}
