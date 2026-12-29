import { toTagged } from '@zgeoff/std';
import type { FoundVm } from '../../core/drivers/vm/types';
import type { ImpID } from '../../core/tables/types';
import type { ProcessSighting } from '../../vm/backends/firecracker/group-record';
import { isImpVm } from '../../vm/backends/firecracker/start-firecracker';
import type { VmStepsDeps } from '../../vm/runtime/vm-steps';
import { isTemplateSocket, readSocketImpId } from '../../vm/storage/read-imp-ids';

export function scanVms(
  deps: Readonly<VmStepsDeps>,
  mode: 'recovery' | 'strict' | 'memory' = 'recovery',
) {
  const processes = deps.runner.listVms(mode !== 'recovery');

  const sightings = new Map<string, ProcessSighting>();

  const records = deps.groups.list();
  let hasUnidentified = false;

  const vms: FoundVm[] =
    mode === 'memory'
      ? []
      : records.map((record) => ({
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

    const id = impID === null ? null : toTagged<ImpID>(impID);
    const temporary = `process:${impID}:${String(process.pid)}:${String(ticks)}`;

    if (mode === 'memory') {
      if (ticks === null) {
        throw new Error(`Cannot read start time for VM process ${String(process.pid)}`);
      }

      if (
        !foreign &&
        record?.vmm?.pid === process.pid &&
        record.vmm.startTicks === ticks &&
        !record.stopped
      ) {
        vms.push({ impID: id, vmID: record.vmId });
      } else {
        if (ticks === 0) {
          throw new Error('Cannot identify an unrecorded VM without its start time');
        }

        sightings.set(temporary, {
          pid: process.pid,
          startTicks: ticks,
          apiSocket: process.apiSocket,
        });

        vms.push({ impID: null, vmID: temporary });
      }

      continue;
    }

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

    vms.push({ impID: id, vmID: temporary });
  }

  if (mode === 'memory') {
    deps.groups.replaceSightings(sightings);
  }

  return { vms, processes, hasUnidentified };
}
