import { toSettledResult } from '@zgeoff/std';
import type { Clock } from '@zgeoff/std';
import { buildNetnsPath } from '../../../core/drivers/network/constants';
import type { ImpVmPaths } from '../../storage/vm-paths';
import { buildGroupNamedFailure } from './build-group-named-failure';
import type { GroupLaunch } from './create-group-launch';
import type { Jails } from './create-jails';
import { setupLaunchCommand } from './setup-launch-command';
import { startFirecracker } from './start-firecracker';
import { removeUffdFiles } from './start-uffd-handler';
import type { LaunchPlan, SpawnVm } from './types';

export interface VmProcessDeps {
  readonly jails: Jails;
  readonly mergeWrapper: string | null;
  readonly spawn: SpawnVm;
  readonly clock: Pick<Clock, 'now'>;
  readonly removeVmMounts: (paths: ImpVmPaths) => Promise<void>;
}

// A failed start releases the VM's mounts, and the group names the failure.
export async function startVmProcess(
  deps: Readonly<VmProcessDeps>,
  plan: Readonly<LaunchPlan>,
  group: GroupLaunch,
): Promise<number> {
  const paths = plan.paths;

  try {
    const argv = await setupLaunchCommand(deps.jails, plan);

    removeUffdFiles(paths);

    // with the jailer, the jailer joins the namespace
    const netns = plan.jail === null ? (plan.netns ?? null) : null;

    return await startFirecracker(argv, paths, plan.cgroup?.procsPath ?? null, {
      mergeWrapper: deps.mergeWrapper,
      netnsPath: netns === null ? null : buildNetnsPath(netns),
      group,
      spawn: deps.spawn,
      clock: deps.clock,
    });
  } catch (error) {
    // the release can find a survivor of its own, and it outranks the start's error
    const release = await toSettledResult(deps.removeVmMounts(paths));

    const failure = release.status === 'rejected' ? release.reason : error;

    throw buildGroupNamedFailure(failure, group.handle.vmId);
  }
}
