import { dirname } from 'node:path';
import type { GroupIndex } from '../backends/firecracker/create-group-index';
import type { GroupRecord } from '../backends/firecracker/group-record';
import { isImpVm } from '../backends/firecracker/start-firecracker';
import type { VmRunner } from '../backends/firecracker/vm-runner';
import type { VmHandle } from '../imps-contract/vm-handle';
import { BUILD_JAIL_ID } from '../storage/constants';
import { buildVmPaths } from '../storage/vm-paths';
import type { ImpVmPaths } from '../storage/vm-paths';

export interface Group {
  readonly record: GroupRecord;
  readonly paths: ImpVmPaths;
  readonly pid: number | null;
  readonly startTicks: number | null;
}

interface GroupFinderDeps {
  readonly runner: VmRunner;
  readonly groups: Pick<GroupIndex, 'readCurrent'>;
  readonly findVmPaths: (impId: string) => ImpVmPaths;
}

type ProcessIdentity = 'owned' | 'unknown' | 'gone';

interface GroupFinder {
  readonly probeSharedSocket: (pid: number | null, paths: ImpVmPaths) => boolean;
  readonly readProcessIdentity: (group: Group) => ProcessIdentity;
  readonly findGroup: (handle: VmHandle) => Group | null;
  readonly requireLiveGroup: (handle: VmHandle) => Group;
  readonly requireGroup: (handle: VmHandle) => Group;

  // A pid can come round again: the VM is the live process with the pid, the imp's owner and the
  // start time that the record kept.
  readonly probeGroupVm: (group: Group) => boolean;
}

export function isLaunchPending(group: Group | null): boolean {
  return group !== null && group.record.stage === undefined && group.record.stopped !== true;
}

export function createGroupFinder(deps: Readonly<GroupFinderDeps>): GroupFinder {
  const runner = deps.runner;

  const readGroup = (handle: VmHandle): Group | null => {
    const record = deps.groups.readCurrent(handle.vmId);

    return record === null
      ? null
      : {
          record,
          paths: findPaths(deps, record),
          pid: record.vmm?.pid ?? null,
          startTicks: record.vmm?.startTicks ?? null,
        };
  };

  const requireGroup = (handle: VmHandle): Group => {
    const group = readGroup(handle);

    if (group === null) {
      throw new Error(`no VM ${handle.vmId} is known`);
    }

    return group;
  };

  const readProcessIdentity = (group: Group): ProcessIdentity => {
    if (group.pid === null) {
      return 'gone';
    }

    let startTicks: number | null;

    try {
      startTicks = runner.readVmStartTicks(group.pid, true);
    } catch {
      return 'unknown';
    }

    if (startTicks === null) {
      return runner.probeVmAlive(group.pid, group.paths) ? 'unknown' : 'gone';
    }

    if (startTicks !== group.startTicks) {
      return 'gone';
    }

    if (!runner.probeVmAlive(group.pid, group.paths)) {
      return group.record.stopped === true ? 'gone' : 'unknown';
    }

    const owner = runner.readVmOwner(group.pid);

    if (isImpVm(owner, group.record.impId, group.record.jailUid)) {
      return 'owned';
    }

    return owner.uid === null ? 'unknown' : 'gone';
  };

  const probeSharedSocket = (pid: number | null, paths: ImpVmPaths): boolean =>
    runner.listVms().some((vm) => vm.pid !== pid && vm.apiSocket === paths.apiSocket);

  const probeGroupVm = (group: Group): boolean =>
    readProcessIdentity(group) === 'owned' && !probeSharedSocket(group.pid, group.paths);

  const requireLiveGroup = (handle: VmHandle): Group => {
    const group = requireGroup(handle);

    if (!probeGroupVm(group)) {
      throw new Error(`VM ${handle.vmId} is no longer running`);
    }

    return group;
  };

  return {
    readProcessIdentity,
    probeSharedSocket,
    findGroup: readGroup,
    requireGroup,
    probeGroupVm,
    requireLiveGroup,
  };
}

function findPaths(deps: Readonly<GroupFinderDeps>, record: Readonly<GroupRecord>): ImpVmPaths {
  const paths = deps.findVmPaths(record.impId);

  if (record.impId === BUILD_JAIL_ID && paths.apiSocket !== record.apiSocket) {
    const directory = dirname(dirname(record.apiSocket));

    return { ...paths, directory, ...buildVmPaths(directory) };
  }

  return paths;
}
