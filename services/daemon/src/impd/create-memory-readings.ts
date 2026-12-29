import { readVmInventory } from '../core/host-memory/read-vm-inventory';
import type { ImpRecord } from '../platform/db/list-imps';
import { listImps } from '../platform/db/list-imps';
import type { ImpDatabase } from '../platform/db/open-database';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import type { GroupIndex } from '../vm/backends/firecracker/create-group-index';
import type { HugePages } from '../vm/backends/firecracker/firecracker-client';
import type { HostResources } from '../vm/host/host-resources';
import type { VmHandle } from '../vm/imps-contract/vm-handle';
import { readRemovalVms, readVmHolds, readVmLaunch } from '../vm/runtime/read-held-vm-ids';
import type { VmRuntime } from '../vm/runtime/vm-runtime';
import { readVmIdentity } from '../vm/sleep/vm-identity';
import { buildImpPaths } from '../vm/storage/build-imp-paths';

interface ReadingSources {
  readonly db: ImpDatabase;
  readonly dataDir: string;
  readonly groups: GroupIndex;
  readonly host: HostResources;
  readonly vms: Pick<VmRuntime, 'listMemoryVMs' | 'probeDiskFree' | 'probeVm' | 'hotplug'>;
  readonly findImpHandle: (imp: ImpRecord) => VmHandle | null;
  readonly getPoolChargeMib: (imp: ImpRecord, pages: HugePages | null | undefined) => number;
}

export function createMemoryReadings(sources: ReadingSources) {
  const db = sources.db;
  const dataDir = sources.dataDir;
  const vms = sources.vms;
  const host = sources.host;
  const readRemovals = () => readRemovalVms(db, sources.groups, vms.probeDiskFree);

  const listAwake = async () => {
    const listed = await listImps(db);
    const removals = await readRemovals();

    return listed.flatMap((imp) => {
      const handle = imp.state === 'running' ? sources.findImpHandle(imp) : null;
      const paths = buildImpPaths(dataDir, imp.id);
      const hugePages = handle && readVmIdentity(paths)?.hugePages;
      const awake = removals.get(imp.id) ?? (handle ? [{ handle, hugePages }] : []);

      return awake.map((vm) => ({
        id: imp.id,
        name: imp.name,
        attributes: toImpAttributes(imp),
        handle: vm.handle,
        unmeasuredMib: removals.has(imp.id) ? imp.maxMemoryMib : undefined,
        lastActiveAt: imp.lastActiveAt.getTime(),
        holdUntil: imp.holdUntil?.getTime() ?? null,
        hugePagesMib: sources.getPoolChargeMib(imp, vm.hugePages),
      }));
    });
  };

  return {
    listAwake,
    readInventory: () =>
      readVmInventory({
        host,
        listVMs: vms.listMemoryVMs,
        listImps: () => listImps(db),
        readRemovals,
        probeVm: vms.probeVm,
        readTemporaryID: (vmID) => {
          const group = sources.groups.readCurrent(vmID);

          return group === null ? null : sources.groups.findTemporaryID(group);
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
