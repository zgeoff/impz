import type { ImpQueries } from '../../platform/db/open-database';
import { listImps } from '../rows/list-imps';
import { readVmInventory } from './read-vm-inventory';
import type { FoundCharge } from './read-vm-inventory';

type InventoryDeps = Parameters<typeof readVmInventory>[0];

// What the VMs of this host take, each beside the imp whose row says that it owns it
export function readHostInventory(
  db: ImpQueries,
  deps: Omit<InventoryDeps, 'listImps'>,
): Promise<readonly FoundCharge[]> {
  return readVmInventory({ ...deps, listImps: () => listImps(db) });
}
