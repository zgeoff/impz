import type { GroupIndex } from '../backends/firecracker/create-group-index';
import type { GroupRecord } from '../backends/firecracker/group-record';
import type { ImpPaths } from '../storage/build-imp-paths';
import { buildImpVmPaths } from '../storage/vm-paths';

export type UsageStart = NonNullable<GroupRecord['usageStart']>;

export interface UsageStarts {
  readonly read: (vmID: string) => UsageStart | null;

  // false when the VM has no record that impd can read now
  readonly write: (impID: string, vmID: string, start: UsageStart) => boolean;
}

interface UsageStartDeps {
  readonly groups: Pick<GroupIndex, 'read' | 'readCurrent' | 'write'>;
  readonly findPaths: (impID: string) => ImpPaths;
}

// What the host's counters held when each VM started. An imp's cgroup and its tap outlive a VM, so
// their counts hold what earlier VMs of the imp used. The start goes with the VM's group record.
export function createUsageStarts(deps: UsageStartDeps): UsageStarts {
  return {
    read: (vmID) => deps.groups.read(vmID)?.usageStart ?? null,
    write: (impID, vmID, start) => {
      const record = deps.groups.readCurrent(vmID);

      if (record?.impId !== impID) {
        return false;
      }

      deps.groups.write(buildImpVmPaths(deps.findPaths(impID)), { ...record, usageStart: start });

      return true;
    },
  };
}
