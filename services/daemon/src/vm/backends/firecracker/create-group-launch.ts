import { buildFirecrackerHandle } from '../../../core/drivers/vm/vm-handle';
import type { VmHandle } from '../../../core/drivers/vm/vm-handle';
import { readStartTicks } from '../../../platform/process/read-stat-fields';
import type { ImpVmPaths } from '../../storage/vm-paths';
import type { GroupIndex } from './create-group-index';
import type { GroupProcess, GroupRecord } from './group-record';

type LaunchPaths = Pick<ImpVmPaths, 'impId' | 'apiSocket' | 'groupFile' | 'groupTempFile'>;

export interface GroupLaunchPlan {
  readonly vmId: string;
  readonly jailUid: number | null;
  readonly isJailed: boolean;
}

// One launch's group record. It is written before the first process spawns, and each process fills
// its field when it exists.
export interface GroupLaunch {
  readonly handle: VmHandle;
  readonly begin: () => void;
  readonly setVmm: (vmm: GroupProcess) => void;
  readonly setPageHandler: (pid: number) => void;
  readonly remove: () => void;
}

export function createGroupLaunch(
  index: GroupIndex,
  paths: Readonly<LaunchPaths>,
  plan: Readonly<GroupLaunchPlan>,
): GroupLaunch {
  let record: GroupRecord = {
    impId: paths.impId,
    vmId: plan.vmId,
    jailUid: plan.jailUid,
    vmm: null,
    jailer: plan.isJailed ? { id: paths.impId } : null,
    pageHandler: null,
    apiSocket: paths.apiSocket,
  };

  const write = (change: Partial<GroupRecord>): void => {
    record = { ...record, ...change };

    index.write(paths, record);
  };

  return {
    handle: buildFirecrackerHandle(plan.vmId),
    begin: () => {
      index.write(paths, record);
    },
    setVmm: (vmm) => {
      write({ vmm });
    },
    setPageHandler: (pid) => {
      write({ pageHandler: readProcess(pid) });
    },
    remove: () => {
      index.remove(paths);
    },
  };
}

function readProcess(pid: number) {
  return { pid, startTicks: readStartTicks(pid) ?? 0 };
}
