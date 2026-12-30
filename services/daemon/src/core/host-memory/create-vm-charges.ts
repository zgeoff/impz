import invariant from 'tiny-invariant';
import type { ImpRecord } from '../../platform/db/list-imps';
import { toImpAttributes } from '../../platform/db/to-imp-attributes';
import type { HostResources, VmRam } from '../../vm/host/host-resources';
import type { AdmissionRequest } from '../../vm/imps-contract/memory-admission';
import { buildFirecrackerHandle } from '../../vm/imps-contract/vm-handle';
import type { FoundCharge } from './read-vm-inventory';
import type { AwakeImp } from './types';

type UnboundedTemplate = Extract<FoundCharge, { pages: 'unknown' }>;

interface ChargeDeps {
  readonly listAwake: () => Promise<AwakeImp[]>;
  readonly getReservationMib: (vmID: string) => number;
  readonly probeStartGone?: (start: Pick<AdmissionRequest, 'id' | 'vmId' | 'name'>) => boolean;
  readonly readRemovalExits?: (candidates: ReadonlyMap<string, string>) => readonly string[];
  readonly probeTemplateGone?: (
    vmID: string,
    apiSocket: string,
    processes: NonNullable<UnboundedTemplate['legacyTemplateProcesses']>,
  ) => boolean;
  readonly host: Pick<HostResources, 'readResidentRam'>;
  readonly observeExit: (vmID: string) => void;
}

export function createVmCharges(deps: ChargeDeps) {
  const known = new Map<string, AwakeImp>();
  const last = new Map<string, VmRam>();
  const starts = new Map<string, AdmissionRequest>();
  const launches = new Set<string>();

  // the VMs that this process admitted, until they exit: a VM found at startup is charged and has
  // no grant until something asks for it
  const granted = new Set<string>();
  const owners = new Map<string, string>();
  const removalOwners = new Map<string, string>();
  const unboundedTemplates = new Map<string, UnboundedTemplate>();

  let hasInventory = false;

  const probeMemoryBounded = () => {
    for (const [vmID, template] of unboundedTemplates) {
      if (
        deps.probeTemplateGone?.(
          vmID,
          template.legacyTemplateSocket,
          template.legacyTemplateProcesses ?? [],
        ) === true
      ) {
        deps.observeExit(vmID);
      }
    }

    return unboundedTemplates.size === 0;
  };

  const remember = (
    imp: ImpRecord | null,
    vmID: string,
    charge: Readonly<{ ramMib: number; poolMib: number; isSurvivor?: boolean | undefined }>,
  ) => {
    const id = imp?.id ?? vmID;
    const name = imp?.name ?? vmID;

    if (imp !== null) {
      owners.set(vmID, imp.id);
      removalOwners.set(vmID, imp.id);
    }

    known.set(vmID, {
      id,
      name,
      attributes:
        imp === null ? { id, name, project: null, owner: null, labels: {} } : toImpAttributes(imp),
      handle: buildFirecrackerHandle(vmID),
      lastActiveAt: imp?.lastActiveAt.getTime() ?? 0,
      holdUntil: imp?.holdUntil?.getTime() ?? null,
      hugePagesMib: charge.poolMib,
      isSleepable: false,
      isSurvivor: charge.isSurvivor === true,
      unmeasuredMib: charge.ramMib,
    });

    starts.delete(vmID);
    launches.delete(vmID);
  };

  const rebuild = (refreshPool: (vm: FoundCharge) => void, found: readonly FoundCharge[]) => {
    hasInventory = true;

    for (const vm of found) {
      if (vm.pages === 'unknown') {
        unboundedTemplates.set(vm.vmID, vm);

        const prior = known.get(vm.vmID);
        const ramMib = Math.max(vm.ramMib, prior?.unmeasuredMib ?? 0);

        remember(null, vm.vmID, {
          ramMib,
          poolMib: Math.max(vm.heldMib, prior?.hugePagesMib ?? 0),
          isSurvivor: true,
        });
      } else {
        unboundedTemplates.delete(vm.vmID);

        const poolMib = vm.pages === 'huge' ? vm.wholeMib : 0;

        remember(vm.imp, vm.vmID, { ...vm, poolMib });
      }

      if (vm.imp === null && vm.socketImpID !== undefined) {
        removalOwners.set(vm.vmID, vm.socketImpID);
      }

      refreshPool(vm);
    }
  };

  return {
    probeMemoryBounded,
    list: async (): Promise<AwakeImp[]> => {
      probeMemoryBounded();

      const listed = await deps.listAwake();

      const exited = new Set(deps.readRemovalExits?.(removalOwners));

      for (const vmID of exited) {
        deps.observeExit(vmID);
      }

      const byVM = new Map(known);

      for (const imp of listed) {
        const vmID = imp.handle.vmId;
        const temporaryIDs = known.has(vmID) ? [] : (imp.temporaryIDs ?? []);

        if ([vmID, ...temporaryIDs].some((id) => exited.has(id))) {
          continue;
        }

        // A crash can leave the row naming an earlier ID of the VM that its imp still runs.
        const sighted = known.has(vmID)
          ? []
          : [...known.keys()].filter(
              (id) =>
                temporaryIDs.includes(id) || (!owners.has(id) && removalOwners.get(id) === imp.id),
            );

        for (const id of sighted.length === 0 ? [vmID] : sighted) {
          byVM.set(id, mergeListed(byVM.get(id), imp));
        }
      }

      if (hasInventory || launches.size > 0) {
        for (const [vmID, start] of starts) {
          if (byVM.has(vmID)) {
            continue;
          }

          const handle = buildFirecrackerHandle(vmID);

          const measured = await deps.host.readResidentRam(handle);

          if (starts.get(vmID) !== start) {
            continue;
          }

          // Launch intent is recorded before spawn. Keep the grant on its own while the process
          // is absent and the grant still covers the start.
          if (
            measured === null &&
            !last.has(vmID) &&
            (!launches.has(vmID) ||
              (deps.getReservationMib(vmID) > 0 && deps.probeStartGone?.(start) === true))
          ) {
            continue;
          }

          if (measured !== null) {
            last.set(vmID, measured);
          }

          const name = start.name ?? start.id;

          byVM.set(vmID, {
            id: start.id,
            name,
            attributes: { id: start.id, name, project: null, owner: null, labels: {} },
            handle,
            lastActiveAt: 0,
            holdUntil: null,
            isSleepable: false,
            hugePagesMib: start.hugePagesMib ?? 0,
            unmeasuredMib: start.memoryMib,
          });
        }
      }

      return [...byVM.values()];
    },
    readRam: async (imp: AwakeImp, read: HostResources['readVmRam']): Promise<VmRam | null> => {
      const vmID = imp.handle.vmId;
      const entry = known.get(vmID);

      const measured = await read(imp.handle);

      const previous = last.get(vmID);

      if (measured !== null && entry !== undefined && known.get(vmID) === entry) {
        last.set(vmID, measured);
      }

      if (imp.isSurvivor === true) {
        return {
          ramMib: Math.max(imp.unmeasuredMib ?? 0, (measured ?? previous)?.ramMib ?? 0),
          hugetlbMib: (measured ?? previous)?.hugetlbMib ?? 0,
        };
      }

      return measured ?? previous ?? null;
    },
    hasGrant: (vmID: string) => granted.has(vmID),
    recordStart: (request: AdmissionRequest) => {
      granted.add(request.vmId);
      owners.set(request.vmId, request.id);

      if (!known.has(request.vmId)) {
        starts.set(request.vmId, request);
      }
    },
    observeLaunch: (vmID: string) => {
      invariant(granted.has(vmID), `VM ${vmID} has no memory grant to launch on`);

      if (starts.has(vmID)) {
        launches.add(vmID);
      }
    },
    listChargedVMs: (impID: string) =>
      [...removalOwners].filter(([, owner]) => owner === impID).map(([vmID]) => vmID),
    getStartMaxMib: (vmID: string) => starts.get(vmID)?.memoryMib,
    readPoolOwner: (vmID: string) =>
      (known.get(vmID)?.hugePagesMib ?? 0) > 0 ? owners.get(vmID) : undefined,
    readUnlistedMib: async (
      request: AdmissionRequest,
      hasReading: boolean,
      readRam: HostResources['readVmRam'],
    ) => {
      if (request.handle === undefined || hasReading) {
        return 0;
      }

      const measured = await readRam(request.handle);

      return measured?.ramMib ?? request.memoryMib;
    },
    probeStartEnded: (vmID: string): boolean => {
      const start = starts.get(vmID);

      // a start that names a handle asked for a VM that runs already
      if (start !== undefined && start.handle === undefined && !launches.has(vmID)) {
        return true;
      }

      const impID = owners.get(vmID);

      if (impID === undefined) {
        return true;
      }

      const name = start?.name ?? known.get(vmID)?.name ?? impID;

      return deps.probeStartGone?.({ id: impID, vmId: vmID, name }) === true;
    },
    rebuild,
    reconcile: (refreshPool: (vm: FoundCharge) => void, found: readonly FoundCharge[]) => {
      const live = new Set(found.map((vm) => vm.vmID));

      for (const vmID of known.keys()) {
        if (!live.has(vmID) && !unboundedTemplates.has(vmID)) {
          deps.observeExit(vmID);
        }
      }

      rebuild(refreshPool, found);
    },
    follow: (before: ImpRecord | null, after: ImpRecord | null) => {
      const oldVMID = before?.vmId;

      if (after === null || (after.vmId === oldVMID && after.state === before?.state)) {
        return;
      }

      if (
        after.vmId === null &&
        typeof oldVMID === 'string' &&
        oldVMID !== '' &&
        (after.state === 'sleeping' || after.state === 'stopped' || after.state === 'error')
      ) {
        deps.observeExit(oldVMID);
      }

      if (after.vmId !== null && (after.state === 'running' || after.state === 'error')) {
        const vmID = after.vmId;
        const existing = known.get(vmID);
        const poolMib = existing?.hugePagesMib ?? starts.get(vmID)?.hugePagesMib ?? 0;
        const isSurvivor = after.state === 'error';

        const ramMib = isSurvivor
          ? after.maxMemoryMib
          : (existing?.unmeasuredMib ?? after.maxMemoryMib);

        remember(after, vmID, { ramMib, poolMib, isSurvivor });
      }
    },
    observeSurvivor: (
      imp: ImpRecord | null,
      vmID: string,
      poolMib: number,
      ramMib = imp?.maxMemoryMib ?? 0,
    ) => {
      const maxPoolMib = Math.max(
        poolMib,
        known.get(vmID)?.hugePagesMib ?? 0,
        starts.get(vmID)?.hugePagesMib ?? 0,
      );

      remember(imp, vmID, { ramMib, poolMib: maxPoolMib, isSurvivor: true });
    },
    observeAdoption: (previousVMID: string, vmID: string) => {
      const previous = known.get(previousVMID);

      known.delete(previousVMID);

      if (previous !== undefined && !known.has(vmID)) {
        known.set(vmID, { ...previous, handle: buildFirecrackerHandle(vmID) });
      }

      transfer(last, previousVMID, vmID);
      transfer(owners, previousVMID, vmID);
      transfer(removalOwners, previousVMID, vmID);

      if (granted.delete(previousVMID)) {
        granted.add(vmID);
      }

      starts.delete(previousVMID);
      launches.delete(previousVMID);
    },
    observeExit: (vmID: string) => {
      known.delete(vmID);
      last.delete(vmID);
      granted.delete(vmID);
      starts.delete(vmID);
      launches.delete(vmID);
      owners.delete(vmID);
      removalOwners.delete(vmID);
      unboundedTemplates.delete(vmID);
    },
    listOwned: (impID: string) =>
      [...owners].filter(([, owner]) => owner === impID).map(([vmID]) => vmID),
  };
}

function mergeListed(charged: AwakeImp | undefined, listed: AwakeImp): AwakeImp {
  if (charged === undefined) {
    return listed;
  }

  return {
    ...charged,
    ...listed,
    handle: charged.handle,
    isSurvivor: listed.isSurvivor === true || charged.isSurvivor === true,
    hugePagesMib: Math.max(charged.hugePagesMib, listed.hugePagesMib),
    unmeasuredMib: listed.unmeasuredMib ?? charged.unmeasuredMib,
  };
}

function transfer<T>(entries: Map<string, T>, previousVMID: string, vmID: string) {
  const value = entries.get(previousVMID);

  entries.delete(previousVMID);

  if (value !== undefined && !entries.has(vmID)) {
    entries.set(vmID, value);
  }
}
