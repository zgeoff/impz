import { dirname } from 'node:path';
import type { OperationRunner } from '@impz/durable';
import { toTagged } from '@zgeoff/std';
import { readVmInventory } from '../core/host-memory/read-vm-inventory';
import type { ImpID } from '../core/tables/types';
import type { ImpRecord } from '../platform/db/list-imps';
import { listImps } from '../platform/db/list-imps';
import type { ImpDatabase } from '../platform/db/open-database';
import { REMOVE_KIND } from '../platform/db/read-open-removals';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import { probeRecordedProcessGone } from '../platform/process/probe-recorded-process-gone';
import type { GroupIndex } from '../vm/backends/firecracker/create-group-index';
import type { HugePages } from '../vm/backends/firecracker/firecracker-client';
import type { GroupProcess, GroupRecord } from '../vm/backends/firecracker/group-record';
import {
  listTemplateWork,
  readTemplateLaunch,
} from '../vm/backends/firecracker/list-template-work';
import type { HostResources } from '../vm/host/host-resources';
import type { AdmissionRequest } from '../vm/imps-contract/memory-admission';
import type { VmHandle } from '../vm/imps-contract/vm-handle';
import { readRemovalVms, readVmHolds, readVmLaunch } from '../vm/runtime/read-held-vm-ids';
import type { VmRuntime } from '../vm/runtime/vm-runtime';
import { readVmIdentity } from '../vm/sleep/vm-identity';
import { buildImpPaths } from '../vm/storage/build-imp-paths';
import { isTemplateSocket, readSocketImpId } from '../vm/storage/read-imp-ids';

interface ReadingSources {
  readonly db: ImpDatabase;
  readonly dataDir: string;
  readonly groups: GroupIndex;
  readonly host: HostResources;
  readonly vms: Pick<
    VmRuntime,
    'listMemoryVMs' | 'probeDiskFree' | 'probeVmGone' | 'probeBuildGone' | 'hotplug'
  >;
  readonly readVmStartTicks: (pid: number) => number | null;
  readonly listParked?: OperationRunner<ImpTransaction>['listParked'];
  readonly findImpHandle: (imp: ImpRecord) => VmHandle | null;
  readonly getPoolChargeMib: (imp: ImpRecord, pages: HugePages | null | undefined) => number;
}

export function createMemoryReadings(sources: ReadingSources) {
  const db = sources.db;
  const dataDir = sources.dataDir;
  const vms = sources.vms;
  const host = sources.host;
  const readRemovals = () => readRemovalVms(db, sources.groups, vms.probeDiskFree);

  const probeTemplateGone = (
    vmID: string,
    apiSocket: string,
    processes: readonly GroupProcess[] = [],
  ) => {
    const launch = readTemplateLaunch(dirname(dirname(apiSocket)));

    return (
      !launch.launchUnreadable &&
      vms.probeBuildGone(vmID, apiSocket, [...processes, ...launch.processes])
    );
  };

  const probeRecordedGone = (record: GroupRecord | null) => {
    const vmm = record?.vmm ?? null;
    const helper = record?.pageHandler ?? null;
    const readTicks = sources.readVmStartTicks;

    return (
      vmm !== null &&
      probeRecordedProcessGone(vmm, readTicks) &&
      (helper === null || probeRecordedProcessGone(helper, readTicks))
    );
  };

  const readFoundVMs = async () => {
    const vmsFound = await vms.listMemoryVMs();

    const byVM = new Map(vmsFound.map((vm) => [vm.vmID, vm]));
    const sockets = new Map(sources.groups.list().map((group) => [group.vmId, group.apiSocket]));

    const readSocket = (vmID: string) =>
      sources.groups.readSighting(vmID)?.apiSocket ?? sockets.get(vmID);

    // A crash can leave a launcher that has yet to run Firecracker, or the page handler of a
    // Firecracker that died before its memory load, so the scan for Firecracker finds neither.
    for (const record of sources.groups.list()) {
      const impID = readSocketImpId(dataDir, record.apiSocket);

      if (
        impID !== null &&
        record.vmm !== null &&
        !record.stopped &&
        !byVM.has(record.vmId) &&
        sources.groups.findTemporaryID(record) === null &&
        !probeRecordedGone(record)
      ) {
        byVM.set(record.vmId, { vmID: record.vmId, impID: toTagged<ImpID>(impID) });
      }
    }

    const templates = [];

    for (const entry of listTemplateWork(dataDir)) {
      const intent = entry.intent;

      if (intent === null) {
        if (entry.processes.length === 0 && !entry.launchUnreadable) {
          continue;
        }

        // The launch pipe can be released before the process has Firecracker's command line.
        const vmID = entry.group?.vmId ?? `legacy-template:${entry.name}`;

        const sighted =
          byVM.get(vmID) ??
          [...byVM.values()].find((vm) => {
            const seen = sources.groups.readSighting(vm.vmID);

            return (
              seen?.apiSocket === entry.apiSocket &&
              (entry.processes.length === 0 ||
                entry.processes.some(
                  (process) =>
                    process.pid === seen.pid &&
                    (process.startTicks <= 0 || process.startTicks === seen.startTicks),
                ))
            );
          });

        const seen = sighted === undefined ? undefined : sources.groups.readSighting(sighted.vmID);

        const processes =
          seen === undefined
            ? entry.processes
            : [
                ...entry.processes.filter((process) => process.pid !== seen.pid),
                { pid: seen.pid, startTicks: seen.startTicks },
              ];

        if (
          !entry.launchUnreadable &&
          probeTemplateGone(sighted?.vmID ?? vmID, entry.apiSocket, processes)
        ) {
          continue;
        }

        if (sighted !== undefined) {
          byVM.delete(sighted.vmID);
        }

        templates.push({
          vmID,
          impID: null,
          legacyTemplateSocket: entry.apiSocket,
          legacyTemplateProcesses: processes,
          ...(sighted !== undefined && { readAsVMID: sighted.vmID }),
        });

        continue;
      }

      const live =
        byVM.get(intent.vmID) ??
        [...byVM.values()].find((vm) => readSocket(vm.vmID) === entry.apiSocket);

      if (
        live === undefined &&
        !entry.launchUnreadable &&
        probeTemplateGone(intent.vmID, entry.apiSocket, entry.processes)
      ) {
        continue;
      }

      if (live !== undefined) {
        byVM.delete(live.vmID);
      }

      templates.push({ vmID: intent.vmID, impID: null, template: intent });
    }

    for (const vmID of byVM.keys()) {
      const socket = readSocket(vmID);

      if (socket === undefined || !isTemplateSocket(dataDir, socket)) {
        continue;
      }

      byVM.delete(vmID);

      if (!probeTemplateGone(vmID, socket)) {
        templates.push({ vmID, impID: null, legacyTemplateSocket: socket });
      }
    }

    return [...byVM.values(), ...templates];
  };

  const listAwake = async () => {
    const listed = await listImps(db);
    const removals = await readRemovals();

    return listed.flatMap((imp) => {
      const handle = imp.state === 'running' ? sources.findImpHandle(imp) : null;
      const paths = buildImpPaths(dataDir, imp.id);
      const hugePages = handle && readVmIdentity(paths)?.hugePages;
      const removing = removals.get(imp.id);

      const present = removing?.filter(
        (vm) => !probeRecordedGone(vm.record) && !vms.probeVmGone(imp.id, vm.handle.vmId),
      );

      const awake = present ?? (handle ? [{ handle, hugePages, isSurvivor: false }] : []);
      const temporaryIDs = sources.groups.listTemporaryIDs(paths);

      return awake.map((vm) => ({
        id: imp.id,
        name: imp.name,
        attributes: toImpAttributes(imp),
        handle: vm.handle,
        temporaryIDs,
        isSleepable: imp.claim === undefined && !removals.has(imp.id),
        isSurvivor: vm.isSurvivor,
        unmeasuredMib: imp.maxMemoryMib,
        lastActiveAt: imp.lastActiveAt.getTime(),
        holdUntil: imp.holdUntil?.getTime() ?? null,
        hugePagesMib: sources.getPoolChargeMib(imp, vm.hugePages),
      }));
    });
  };

  return {
    listAwake,
    probeTemplateGone,
    probeStartGone: (start: Pick<AdmissionRequest, 'id' | 'vmId' | 'name'>) =>
      start.name !== null && vms.probeVmGone(start.id, start.vmId),
    readRamMib: async (imp: Readonly<{ handle: VmHandle }>) => {
      const ram = await host.readVmRam(imp.handle);

      return ram?.ramMib ?? null;
    },
    readRemovalExits: (candidates: ReadonlyMap<string, string>): readonly string[] => {
      // An active stop publishes exits in its commit. A parked stop has no commit to follow.
      const parked = new Set(
        sources
          .listParked?.()
          .flatMap((work) =>
            work.kind === REMOVE_KIND && work.step === 'stop' ? (work.targetId ?? []) : [],
          ),
      );

      const exited = [];

      for (const [vmID, impID] of candidates) {
        if (!parked.has(impID)) {
          continue;
        }

        const record = sources.groups.read(vmID);

        if (
          (record?.impId === impID && probeRecordedGone(record)) ||
          vms.probeVmGone(impID, vmID)
        ) {
          exited.push(vmID);
        }
      }

      return exited;
    },
    readInventory: () =>
      readVmInventory({
        host,
        listVMs: readFoundVMs,
        listImps: () => listImps(db),
        readRemovals: async () => {
          const removals = await readRemovals();

          return new Map(
            [...removals].map(([id, guests]) => [
              id,
              guests.map((guest) => ({
                handle: guest.handle,
                hugePages: guest.hugePages,
                process: guest.record?.vmm ?? null,
                pageHandler: guest.record?.pageHandler ?? null,
                isSurvivor: guest.isSurvivor,
                temporaryID:
                  guest.record === null ? null : sources.groups.findTemporaryID(guest.record),
              })),
            ]),
          );
        },
        readVmStartTicks: sources.readVmStartTicks,
        probeProcessGone: (vmID) => {
          const sighted = sources.groups.readSighting(vmID);

          return sighted === undefined
            ? probeRecordedGone(sources.groups.read(vmID))
            : probeRecordedProcessGone(sighted, sources.readVmStartTicks);
        },
        readHolds: () => readVmHolds(db),
        readLaunch: (id, vmID) => readVmLaunch(db, id, vmID),
        readPages: (id) => {
          const identity = readVmIdentity(buildImpPaths(dataDir, id));

          return identity === null ? undefined : (identity.hugePages ?? 'None');
        },
        wholePoolMib: (imp) => sources.getPoolChargeMib(imp, '2M'),
        readGuest: vms.hotplug?.readGuestMemory,
      }),
  };
}
