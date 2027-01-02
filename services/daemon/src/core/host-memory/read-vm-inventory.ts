import { probeRecordedProcessGone } from '../../platform/process/probe-recorded-process-gone';
import type { HostResources, VmRam } from '../../vm/host/host-resources';
import { buildFirecrackerHandle } from '../drivers/vm/vm-handle';
import type { VmHandle } from '../drivers/vm/vm-handle';
import type { ImpRecord } from '../rows/list-imps';
import { pickPoolCommitment } from './pick-pool-commitment';

interface RecordedProcess {
  readonly pid: number;
  readonly startTicks: number;
}

interface FoundVM {
  readonly vmID: string;
  readonly impID: string | null;
  readonly socketImpID?: string;
  readonly template?: { readonly memoryMib: number; readonly poolMib: number };
  readonly legacyTemplateSocket?: string;
  readonly legacyTemplateProcesses?: readonly RecordedProcess[];
  readonly readAsVMID?: string;
}

interface InventoryDeps {
  readonly host: Pick<HostResources, 'readVmRam' | 'poolCap' | 'hugePages'>;
  readonly listVMs: () => Promise<readonly FoundVM[]>;
  readonly listImps: () => Promise<readonly ImpRecord[]>;
  readonly readRemovals: () => Promise<
    ReadonlyMap<
      string,
      readonly {
        readonly handle: VmHandle;
        readonly hugePages: string | null;
        readonly process: RecordedProcess | null;
        readonly pageHandler?: RecordedProcess | null;
        readonly isSurvivor?: boolean;
        readonly temporaryID: string | null;
      }[]
    >
  >;

  // Null confirms exit. A failed procfs read throws.
  readonly readVmStartTicks: (pid: number) => number | null;

  // True only when the process that the scan found for this VM is known to have exited.
  readonly probeProcessGone: (vmID: string) => boolean;
  readonly readHolds: () => Promise<
    ReadonlyMap<string, { readonly impID: string; readonly undo: boolean }>
  >;
  readonly readLaunch: (
    impID: string,
    vmID: string,
  ) => Promise<{ readonly hugePages: string | null } | undefined>;
  readonly readPages: (id: string) => string | undefined;
  readonly wholePoolMib: (imp: Pick<ImpRecord, 'maxMemoryMib' | 'memoryMib'>) => number;
  readonly readGuest:
    | ((
        handle: VmHandle,
      ) => Promise<{ readonly pluggedMib: number; readonly requestedMib: number }>)
    | undefined;
}

interface Charge {
  readonly vmID: string;
  readonly imp: ImpRecord | null;
  readonly socketImpID?: string;
  readonly ramMib: number;
  readonly isSurvivor?: boolean;
}

export type FoundCharge = Charge &
  (
    | { readonly pages: 'host' }
    | { readonly pages: 'huge'; readonly wholeMib: number; readonly cappedMib: number | null }
    | {
        readonly pages: 'unknown';
        readonly legacyTemplateSocket: string;
        readonly legacyTemplateProcesses?: readonly RecordedProcess[];
        readonly heldMib: number;
      }
  );

// A row can still name the old VM while a child holds its replacement.
// Removal and template launch records can keep charging a VM that the process scan missed.
export async function readVmInventory(deps: InventoryDeps): Promise<readonly FoundCharge[]> {
  const found = await deps.listVMs();
  const rows = await deps.listImps();
  const removals = await deps.readRemovals();
  const holds = await deps.readHolds();

  const imps = new Map(rows.map((imp) => [imp.id, imp]));
  const live = new Map(found.map((vm) => [vm.vmID, vm]));
  const unrecorded = new Set(found.flatMap((vm) => vm.socketImpID ?? []));
  const measuredRemovals = new Map<string, VmRam | null>();

  const undoing = new Set(
    [...holds.values()].filter((hold) => hold.undo).map((hold) => hold.impID),
  );

  for (const [id, guests] of removals) {
    for (const guest of guests) {
      const vmID = guest.handle.vmId;
      const temporaryID = guest.temporaryID;

      if (live.has(vmID) || (temporaryID !== null && live.has(temporaryID))) {
        continue;
      }

      // Saved IDs without a recorded process only supply fallback charges for a missing sighting.
      const helper = guest.pageHandler ?? null;

      if (guest.process === null && helper === null && unrecorded.has(id)) {
        continue;
      }

      if (guest.process !== null) {
        const measured = await deps.host.readVmRam(guest.handle);

        if (
          measured === null &&
          probeRecordedProcessGone(guest.process, deps.readVmStartTicks) &&
          (helper === null || probeRecordedProcessGone(helper, deps.readVmStartTicks))
        ) {
          continue;
        }

        measuredRemovals.set(vmID, measured);
      }

      live.set(vmID, { vmID, impID: id });
    }
  }

  const counts = new Map<string, number>();

  for (const vm of live.values()) {
    const id = vm.impID ?? vm.socketImpID;

    if (id !== undefined) {
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }

  const charges: FoundCharge[] = [];

  for (const vm of live.values()) {
    const vmID = vm.vmID;

    if (vm.legacyTemplateSocket !== undefined) {
      const handle = buildFirecrackerHandle(vm.readAsVMID ?? vmID);

      const measured = await deps.host.readVmRam(handle);

      charges.push({
        vmID,
        imp: null,
        ramMib: measured?.ramMib ?? 0,
        heldMib: measured?.hugetlbMib ?? 0,
        isSurvivor: true,
        pages: 'unknown',
        legacyTemplateSocket: vm.legacyTemplateSocket,
        ...(vm.legacyTemplateProcesses !== undefined && {
          legacyTemplateProcesses: vm.legacyTemplateProcesses,
        }),
      });

      continue;
    }

    if (vm.template !== undefined) {
      const charge = { vmID, imp: null, ramMib: vm.template.memoryMib, isSurvivor: true };
      const wholeMib = vm.template.poolMib;

      const templateCharge: FoundCharge =
        wholeMib === 0
          ? { ...charge, pages: 'host' }
          : { ...charge, pages: 'huge', wholeMib, cappedMib: null };

      charges.push(templateCharge);
      continue;
    }

    const id = vm.impID ?? vm.socketImpID;
    const handle = buildFirecrackerHandle(vmID);
    const removalReading = measuredRemovals.get(vmID);

    const measured =
      removalReading === undefined ? await deps.host.readVmRam(handle) : removalReading;

    const row = id === undefined ? undefined : imps.get(id);
    const removal = id === undefined ? undefined : removals.get(id);
    const hold = holds.get(vmID);

    const launch =
      row === undefined || vm.impID === null ? undefined : await deps.readLaunch(row.id, vmID);

    const isHeld = hold !== undefined && hold.impID === vm.impID;

    const mayBeSurvivor =
      vm.socketImpID !== undefined && (row?.state === 'error' || undoing.has(vm.socketImpID));

    const owned =
      row !== undefined &&
      (removal === undefined
        ? (vm.impID !== null && (row.vmId === vmID || isHeld || launch !== undefined)) ||
          mayBeSurvivor
        : removal.length > 0);

    if (!owned) {
      const mapped = await deps.host.hugePages?.readMappedMib(handle);

      const isUnmeasured = measured === null || (mapped === null && row === undefined);

      if (isUnmeasured && deps.probeProcessGone(vmID)) {
        continue;
      }

      if (measured === null) {
        throw new Error(`Cannot measure VM ${vmID} and no owner bounds its RAM`);
      }

      if (mapped === null && row === undefined) {
        throw new Error(`Cannot measure the pool pages of unowned VM ${vmID}`);
      }

      const needsBound = vm.socketImpID !== undefined || (mapped ?? 0) === 0;
      const possiblePoolMib = needsBound && row !== undefined ? deps.wholePoolMib(row) : 0;
      const wholeMib = Math.max(measured.hugetlbMib, mapped ?? 0, possiblePoolMib);

      const charge = {
        vmID,
        imp: null,
        ramMib: measured.ramMib,
        ...(id !== undefined && { socketImpID: id }),
      };

      const unowned: FoundCharge =
        wholeMib === 0
          ? { ...charge, pages: 'host' }
          : { ...charge, pages: 'huge', wholeMib, cappedMib: null };

      charges.push(unowned);
      continue;
    }

    const survivor =
      row.state === 'error' ||
      (isHeld && hold.undo) ||
      mayBeSurvivor ||
      removal?.some((guest) => guest.isSurvivor === true) === true;

    const ramMib = survivor ? row.maxMemoryMib : (measured?.ramMib ?? row.maxMemoryMib);
    const charge = { vmID, imp: row, ramMib, ...(survivor && { isSurvivor: true }) };

    const removing = removal?.find(
      (guest) => guest.handle.vmId === vmID || guest.temporaryID === vmID,
    );

    const saved = launch ?? removing;
    let pages = saved?.hugePages;

    // Reconciliation can give an error row a new VM ID while keeping the previous boot's vm.json.
    if (saved === undefined && row.vmId === vmID && row.state !== 'error') {
      pages = deps.readPages(row.id);
    }

    const heldMib = measured?.hugetlbMib ?? 0;

    if (pages !== undefined && pages !== '2M' && heldMib === 0) {
      charges.push({ ...charge, pages: 'host' });
      continue;
    }

    const wholeMib = Math.max(deps.wholePoolMib(row), heldMib);

    const canCap =
      !survivor &&
      pages === '2M' &&
      vm.impID !== null &&
      measured !== null &&
      counts.get(row.id) === 1 &&
      row.memoryMib < row.maxMemoryMib;

    const cappedMib = canCap ? await readCappedMib(deps, row, handle, heldMib) : null;

    charges.push({ ...charge, pages: 'huge', wholeMib, cappedMib });
  }

  return charges;
}

async function readCappedMib(
  deps: InventoryDeps,
  imp: ImpRecord,
  handle: VmHandle,
  heldMib: number,
) {
  const capped = await deps.host.poolCap?.probeCapped(imp.id, handle);

  if (capped !== true || !deps.readGuest) {
    return null;
  }

  const guest = await deps.readGuest(handle).catch(() => null);

  return guest === null
    ? null
    : pickPoolCommitment(null, {
        baseMib: imp.memoryMib,
        pluggedMib: guest.pluggedMib,
        requestedMib: guest.requestedMib,
        heldMib,
      });
}
