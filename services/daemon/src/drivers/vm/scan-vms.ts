import { toTagged } from '@zgeoff/std';
import type { FoundMemoryVm } from '../../core/drivers/vm/types';
import type { ImpID } from '../../core/tables/types';
import type { ProcessSighting } from '../../vm/backends/firecracker/group-record';
import { isImpVm } from '../../vm/backends/firecracker/start-firecracker';
import type { RuntimeDriver, VmStepsDeps } from '../../vm/runtime/vm-steps';
import { isTemplateSocket, readSocketImpId } from '../../vm/storage/read-imp-ids';

export function scanVms(
  deps: Readonly<VmStepsDeps>,
  mode: 'recovery' | 'strict' | 'memory' = 'recovery',
) {
  const runner = deps.runner;
  const listed = runner.listVms(mode !== 'recovery');

  const templateStarts = new Map(
    (mode === 'memory' ? listed : [])
      .filter((vm) => isTemplateSocket(deps.dataDir, vm.apiSocket))
      .map((vm) => [vm.pid, runner.readVmStartTicks(vm.pid, true)]),
  );

  // A template's sighting can become a durable group record. Verify the socket between
  // two reads of the start time, since the first listing may describe a recycled PID.
  const confirmed = new Map(
    (templateStarts.size === 0 ? [] : runner.listVms(true))
      .filter((vm) => templateStarts.has(vm.pid))
      .map((vm) => [vm.pid, vm]),
  );

  const processes = [];

  const sightings = new Map<string, ProcessSighting>();

  const records = deps.groups.list();
  const strays: ReturnType<RuntimeDriver['scan']>['strays'][number][] = [];

  const vms: FoundMemoryVm[] =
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

  for (const process of listed) {
    const impID = readSocketImpId(deps.dataDir, process.apiSocket);

    if (impID === null && !isTemplateSocket(deps.dataDir, process.apiSocket)) {
      processes.push(process);
      continue;
    }

    const record = bySocket.get(process.apiSocket);
    const before = templateStarts.get(process.pid);
    const observed = confirmed.get(process.pid);
    const ticks = runner.readVmStartTicks(process.pid, mode !== 'recovery');

    if (ticks === null && mode !== 'recovery') {
      continue;
    }

    if (before !== undefined && (ticks !== before || observed?.apiSocket !== process.apiSocket)) {
      continue;
    }

    processes.push(process);

    const owner = observed?.owner ?? process.owner;

    const foreign =
      impID !== null &&
      owner.cgroup?.startsWith('/imps/') === true &&
      !isImpVm(owner, impID, record?.jailUid ?? null);

    const id = impID === null ? null : toTagged<ImpID>(impID);
    const temporary = `process:${impID}:${String(process.pid)}:${String(ticks)}`;

    if (mode === 'memory') {
      if (
        !foreign &&
        record?.vmm?.pid === process.pid &&
        record.vmm.startTicks === ticks &&
        !record.stopped
      ) {
        vms.push({ impID: id, vmID: record.vmId });
      } else {
        if (ticks === null || ticks === 0) {
          throw new Error('Cannot identify an unrecorded VM without its start time');
        }

        sightings.set(temporary, {
          pid: process.pid,
          startTicks: ticks,
          apiSocket: process.apiSocket,
        });

        vms.push({
          impID: null,
          vmID: temporary,
          ...(id === null || foreign ? {} : { socketImpID: id }),
        });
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

    strays.push({ pid: process.pid, apiSocket: process.apiSocket, owner, isForeign: foreign });
    vms.push({ impID: id, vmID: temporary });
  }

  if (mode === 'memory') {
    deps.groups.replaceSightings(sightings);
  }

  return { vms, processes, strays };
}
