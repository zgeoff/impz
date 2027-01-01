import type { RamGovernor } from '../core/host-memory/ram-governor';
import type { FoundCharge } from '../core/host-memory/read-vm-inventory';
import type { createImpdLifecycle } from './create-impd-lifecycle';

export async function matchImpdImps(
  lifecycle: Pick<ReturnType<typeof createImpdLifecycle>, 'begin'>,
  governed: Readonly<{
    imps: { matchImps: () => Promise<void> };
    governor: Pick<RamGovernor, 'reconcileInventory'>;
    readVmInventory: () => Promise<readonly FoundCharge[]>;
  }>,
): Promise<void> {
  lifecycle.begin('match');

  await governed.imps.matchImps();

  const inventory = await governed.readVmInventory();

  governed.governor.reconcileInventory(inventory);
}
