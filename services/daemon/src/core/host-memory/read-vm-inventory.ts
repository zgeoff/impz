import type { ImpRecord } from '../../platform/db/list-imps';
import type { HostResources } from '../../vm/host/host-resources';
import { buildFirecrackerHandle } from '../../vm/imps-contract/vm-handle';
import type { VmHandle } from '../../vm/imps-contract/vm-handle';
import { pickPoolCommitment } from './pick-pool-commitment';

interface FoundVM {
  readonly vmID: string;
  readonly impID: string | null;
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
      }[]
    >
  >;
  readonly readHolds: () => Promise<
    ReadonlyMap<string, { readonly impID: string; readonly undo: boolean }>
  >;
  readonly readLaunch: (
    impID: string,
    vmID: string,
  ) => Promise<{ readonly hugePages: string | null } | undefined>;
  readonly readPages: (id: string) => string | undefined;
  readonly wholePoolMib: (imp: ImpRecord) => number;
  readonly readGuest:
    | ((
        handle: VmHandle,
      ) => Promise<{ readonly pluggedMib: number; readonly requestedMib: number }>)
    | undefined;
}

interface Charge {
  readonly vmID: string;
  readonly imp: ImpRecord | null;
  readonly ramMib: number;
}

export type FoundCharge = Charge &
  (
    | { readonly pages: 'host' }
    | { readonly pages: 'huge'; readonly wholeMib: number; readonly cappedMib: number | null }
  );

// A row can still name the old VM while a child holds its replacement.
// Only a removal can keep charging a saved ID absent from a complete process scan.
export async function readVmInventory(deps: InventoryDeps): Promise<readonly FoundCharge[]> {
  const found = await deps.listVMs();
  const rows = await deps.listImps();
  const removals = await deps.readRemovals();
  const holds = await deps.readHolds();

  const imps = new Map(rows.map((imp) => [imp.id, imp]));
  const live = new Map(found.map((vm) => [vm.vmID, vm.impID]));

  for (const [id, guests] of removals) {
    for (const guest of guests) {
      live.set(guest.handle.vmId, id);
    }
  }

  const counts = new Map<string, number>();

  for (const id of live.values()) {
    if (id !== null) {
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }

  const charges: FoundCharge[] = [];

  for (const [vmID, id] of live) {
    const handle = buildFirecrackerHandle(vmID);

    const measured = await deps.host.readVmRam(handle);

    const row = id === null ? undefined : imps.get(id);
    const removal = id === null ? undefined : removals.get(id);
    const removing = removal?.find((guest) => guest.handle.vmId === vmID);
    const hold = holds.get(vmID);
    const isHeld = hold !== undefined && hold.impID === id;

    const owned =
      row !== undefined &&
      (removal === undefined ? row.vmId === vmID || isHeld : removing !== undefined);

    if (!owned) {
      if (measured === null) {
        throw new Error(`Cannot measure VM ${vmID} and no owner bounds its RAM`);
      }

      const mapped = await deps.host.hugePages?.readMappedMib(handle);

      if (mapped === null) {
        throw new Error(`Cannot measure the pool pages of unowned VM ${vmID}`);
      }

      const wholeMib = Math.max(measured.hugetlbMib, mapped ?? 0);
      const charge = { vmID, imp: null, ramMib: measured.ramMib };

      const unowned: FoundCharge =
        wholeMib === 0
          ? { ...charge, pages: 'host' }
          : { ...charge, pages: 'huge', wholeMib, cappedMib: null };

      charges.push(unowned);
      continue;
    }

    const survivor = row.state === 'error' || (isHeld && hold.undo);
    const ramMib = survivor ? row.maxMemoryMib : (measured?.ramMib ?? row.maxMemoryMib);
    const charge = { vmID, imp: row.vmId === vmID ? row : null, ramMib };

    const launch = await deps.readLaunch(row.id, vmID);

    // A pruned child's page type cannot be inferred from an earlier boot's vm.json.
    const current = row.vmId === vmID && !survivor;

    const pages =
      launch === undefined
        ? (removing?.hugePages ?? (current ? deps.readPages(row.id) : '2M'))
        : launch.hugePages;

    const heldMib = measured?.hugetlbMib ?? 0;

    if (pages !== '2M' && heldMib === 0) {
      charges.push({ ...charge, pages: 'host' });
      continue;
    }

    const wholeMib = Math.max(deps.wholePoolMib(row), heldMib);

    const canCap =
      !survivor &&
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
