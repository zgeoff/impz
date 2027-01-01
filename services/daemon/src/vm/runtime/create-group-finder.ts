import { dirname } from 'node:path';
import type { Clock } from '@zgeoff/std';
import type { VmHandle } from '../../core/drivers/vm/vm-handle';
import type { GroupIndex } from '../backends/firecracker/create-group-index';
import type { GroupRecord } from '../backends/firecracker/group-record';
import { isImpVm } from '../backends/firecracker/start-firecracker';
import type { VmRunner } from '../backends/firecracker/vm-runner';
import { waitForVmIdentity } from '../backends/firecracker/wait-for-vm-identity';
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
  readonly waitForProcessIdentity: (
    group: Group,
    clock: Pick<Clock, 'now' | 'sleep'>,
  ) => Promise<ProcessIdentity>;
  readonly findGroup: (handle: VmHandle) => Group | null;
  readonly requireLiveGroup: (handle: VmHandle) => Group;
  readonly requireGroup: (handle: VmHandle) => Group;

  // A pid can come round again: the VM is the live process with the pid, the imp's owner and the
  // start time that the record kept.
  readonly probeGroupVm: (group: Group) => boolean;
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

  const readIdentity = (group: Group): ProcessIdentity | null => {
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
      // A matching start time can outlive an unreadable command line during exec.
      return group.record.stopped === true ? 'gone' : null;
    }

    const owner = runner.readVmOwner(group.pid);

    if (isImpVm(owner, group.record.impId, group.record.jailUid)) {
      return 'owned';
    }

    return owner.uid === null ? 'unknown' : 'gone';
  };

  const readProcessIdentity = (group: Group): ProcessIdentity => readIdentity(group) ?? 'unknown';

  const waitForProcessIdentity: GroupFinder['waitForProcessIdentity'] = async (group, clock) => {
    const identity = readIdentity(group);

    if (identity !== null) {
      return identity;
    }

    const resolved = await waitForVmIdentity(() => {
      const current = deps.groups.readCurrent(group.record.vmId);

      if (current?.vmm?.pid !== group.pid || current?.vmm?.startTicks !== group.startTicks) {
        return 'unknown';
      }

      const currentIdentity = readIdentity(group);

      // The old process can be gone while its replacement already names the same socket.
      return currentIdentity === 'gone' &&
        group.pid !== null &&
        runner.probeVmAlive(group.pid, group.paths)
        ? 'unknown'
        : currentIdentity;
    }, clock);

    return resolved ?? 'unknown';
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
    waitForProcessIdentity,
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
