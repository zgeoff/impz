import { NoJailCgroupError } from '../../core/drivers/vm/no-jail-cgroup-error';
import type { VmPlacement } from '../../core/drivers/vm/types';
import { buildFirecrackerHandle } from '../../core/drivers/vm/vm-handle';
import type { CpuCgroups, ImpCgroup } from '../backends/firecracker/cpu-cgroups';
import type { JailUser } from '../backends/firecracker/create-jails';
import type { createGroupFinder } from './create-group-finder';

interface SetupDeps extends Pick<
  ReturnType<typeof createGroupFinder>,
  'findGroup' | 'readProcessIdentity'
> {
  readonly cgroups: CpuCgroups;
  readonly findJail: (placement: VmPlacement) => JailUser | null;
}

export function createVmCgroupSetup(deps: SetupDeps) {
  const setupCgroup = (placement: VmPlacement): ImpCgroup | null => {
    if (deps.cgroups.isEnforced && !deps.cgroups.probeExclusive(placement.impId, null)) {
      throw new Error(`Cannot prepare the occupied cgroup for ${placement.impId}`);
    }

    const cgroup = deps.cgroups.setup(placement.impId, placement.cpu, placement.memoryMib);

    if (cgroup === null && deps.findJail(placement) !== null) {
      throw new NoJailCgroupError();
    }

    return cgroup;
  };

  const setupLiveCgroup = (placement: VmPlacement, vmID: string): ImpCgroup | null => {
    if (!deps.cgroups.isEnforced) {
      return null;
    }

    const impID = placement.impId;
    const handle = buildFirecrackerHandle(vmID);

    const ownsCgroup = () => {
      const group = deps.findGroup(handle);

      return (
        group !== null &&
        group.record.impId === impID &&
        group.pid !== null &&
        deps.readProcessIdentity(group) === 'owned' &&
        deps.cgroups.probeExclusive(impID, group.pid, group.record.pageHandler)
      );
    };

    const requireOwnership = () => {
      if (!ownsCgroup()) {
        throw new Error(`VM ${vmID} does not exclusively own the cgroup for ${impID}`);
      }
    };

    if (!ownsCgroup() && deps.cgroups.probeExclusive(impID, null)) {
      const group = deps.findGroup(handle);

      if (
        deps.findJail(placement) === null ||
        (group !== null && deps.readProcessIdentity(group) === 'gone')
      ) {
        return null;
      }
    }

    requireOwnership();

    const cgroup = deps.cgroups.setup(impID, placement.cpu, placement.memoryMib);

    if (cgroup === null) {
      return null;
    }

    const guard = (write: () => void) => () => {
      requireOwnership();
      write();
    };

    return {
      procsPath: cgroup.procsPath,
      liftLimit: guard(cgroup.liftLimit),
      liftMemoryLimit: guard(cgroup.liftMemoryLimit),
      applyLimit: guard(cgroup.applyLimit),
    };
  };

  return { setupCgroup, setupLiveCgroup };
}
