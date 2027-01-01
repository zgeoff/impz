import { existsSync } from 'node:fs';
import { buildFirecrackerHandle, buildVmId } from '../../../core/drivers/vm/vm-handle';
import type { VmHandle } from '../../../core/drivers/vm/vm-handle';
import { readStartTicks } from '../../../platform/process/read-stat-fields';
import type { ImpVmPaths } from '../../storage/vm-paths';
import type { GroupIndex } from './create-group-index';
import { readGroupRecord } from './group-record';
import {
  isImpVm,
  probeJailedFirecracker,
  probeProcessAlive,
  readVmOwner,
} from './start-firecracker';
import { readHandlerState } from './start-uffd-handler';

// A record that names the VM's process keeps its ID, so a second start reuses what the first
// minted. A VM that an older impd started has a pid file and no record: its owner shows whose it
// is, and it gets a record with a new ID.
export interface AdoptedProcess {
  readonly pid: number;
  readonly jailUid: number | null;
}

export function adoptGroup(
  groups: GroupIndex,
  paths: Readonly<ImpVmPaths>,
  vm: Readonly<AdoptedProcess>,
  procRoot = '/proc',
): VmHandle | null {
  if (
    !probeProcessAlive(vm.pid, paths.apiSocket, procRoot) ||
    !isImpVm(readVmOwner(vm.pid, procRoot), paths.impId, vm.jailUid)
  ) {
    return null;
  }

  const startTicks = readStartTicks(vm.pid, procRoot) ?? 0;
  const found = readGroupRecord(paths);

  if (found?.vmm === null && found.jailUid === vm.jailUid && startTicks !== 0) {
    groups.write(paths, { ...found, vmm: { pid: vm.pid, startTicks } });

    return buildFirecrackerHandle(found.vmId);
  }

  if (found?.vmm?.pid === vm.pid && found.vmm.startTicks === startTicks) {
    groups.write(paths, found);

    return buildFirecrackerHandle(found.vmId);
  }

  const handler = readHandlerState(paths, procRoot);
  const vmId = buildVmId();

  const record = {
    impId: paths.impId,
    vmId,
    jailUid: vm.jailUid,
    vmm: { pid: vm.pid, startTicks },
    jailer: probeJailedFirecracker(vm.pid, procRoot) ? { id: paths.impId } : null,
    pageHandler:
      handler.state === 'alive'
        ? { pid: handler.pid, startTicks: readStartTicks(handler.pid, procRoot) ?? 0 }
        : null,
    apiSocket: paths.apiSocket,
  };

  // an imp whose directory is gone still has a VM to stop, so the record stays in memory
  if (existsSync(paths.directory)) {
    groups.write(paths, record);
  } else {
    groups.hold(paths, record);
  }

  return buildFirecrackerHandle(vmId);
}
