import { toTagged } from '@zgeoff/std';
import type { FoundVm } from '../../core/drivers/vm/types';
import type { ImpID } from '../../core/tables/types';
import { isImpVm } from '../../vm/backends/firecracker/start-firecracker';
import type { VmStepsDeps } from '../../vm/runtime/vm-steps';
import { isTemplateSocket, readSocketImpId } from '../../vm/storage/read-imp-ids';

export function scanVms(deps: Readonly<VmStepsDeps>, strict = false) {
  const processes = deps.runner.listVms(strict);
  const records = deps.groups.list();
  let hasUnidentified = false;

  const vms: FoundVm[] = records.map((record) => ({
    vmID: record.vmId,
    impID:
      readSocketImpId(deps.dataDir, record.apiSocket) === null
        ? null
        : toTagged<ImpID>(record.impId),
  }));

  const bySocket = new Map(records.map((record) => [record.apiSocket, record]));

  for (const process of processes) {
    const impID = readSocketImpId(deps.dataDir, process.apiSocket);

    if (impID === null && !isTemplateSocket(deps.dataDir, process.apiSocket)) {
      continue;
    }

    const record = bySocket.get(process.apiSocket);
    const ticks = deps.runner.readVmStartTicks(process.pid);
    const owner = process.owner;

    const foreign =
      impID !== null &&
      owner.cgroup?.startsWith('/imps/') === true &&
      !isImpVm(owner, impID, record?.jailUid ?? null);

    if (
      !foreign &&
      record !== undefined &&
      (record.vmm === null || (record.vmm.pid === process.pid && record.vmm.startTicks === ticks))
    ) {
      if (record.vmm === null) {
        bySocket.delete(process.apiSocket);
      }

      continue;
    }

    if (!foreign) {
      hasUnidentified = true;
    }

    vms.push({
      impID: impID === null ? null : toTagged<ImpID>(impID),
      vmID: `process:${impID}:${String(process.pid)}:${String(ticks)}`,
    });
  }

  return { vms, processes, hasUnidentified };
}
