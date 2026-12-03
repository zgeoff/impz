import type { GroupIndex } from '../backends/firecracker/create-group-index';
import type { GroupRecord } from '../backends/firecracker/group-record';
import { isImpVm } from '../backends/firecracker/start-firecracker';
import type { VmRunner } from '../backends/firecracker/vm-runner';
import type { VmHandle } from '../imps-contract/vm-handle';
import type { ImpVmPaths } from '../storage/vm-paths';

export interface Group {
  readonly record: GroupRecord;
  readonly paths: ImpVmPaths;
  readonly pid: number | null;
  readonly startTicks: number | null;
}

interface GroupFinderDeps {
  readonly runner: VmRunner;
  readonly groups: GroupIndex;
  readonly findVmPaths: (impId: string) => ImpVmPaths;
}

interface GroupFinder {
  readonly findGroup: (handle: VmHandle) => Group | null;
  readonly requireGroup: (handle: VmHandle) => Group;

  // A pid can come round again: the VM is the live process with the pid, the imp's owner and the
  // start time that the record kept.
  readonly probeGroupVm: (group: Group) => boolean;
}

export function createGroupFinder(deps: Readonly<GroupFinderDeps>): GroupFinder {
  const runner = deps.runner;

  const findGroup = (handle: VmHandle): Group | null => {
    const record = deps.groups.read(handle.vmId);

    return record === null
      ? null
      : {
          record,
          paths: deps.findVmPaths(record.impId),
          pid: record.vmm?.pid ?? null,
          startTicks: record.vmm?.startTicks ?? null,
        };
  };

  const requireGroup = (handle: VmHandle): Group => {
    const group = findGroup(handle);

    if (group === null) {
      throw new Error(`no VM ${handle.vmId} is known`);
    }

    return group;
  };

  const probeGroupVm = (group: Group): boolean =>
    group.pid !== null &&
    runner.probeVmAlive(group.pid, group.paths) &&
    runner.readVmStartTicks(group.pid) === group.startTicks &&
    isImpVm(runner.readVmOwner(group.pid), group.record.impId, group.record.jailUid);

  return { findGroup, requireGroup, probeGroupVm };
}
