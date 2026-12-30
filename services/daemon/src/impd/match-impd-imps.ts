import type { RamGovernor } from '../core/host-memory/ram-governor';
import type { FoundCharge } from '../core/host-memory/read-vm-inventory';
import type { createImpdLifecycle } from './create-impd-lifecycle';
import type { createImpdTables } from './create-impd-tables';
import type { ImpdDeps } from './impd-deps';
import { readImpWorkIds } from './read-imp-work-ids';

export async function matchImpdImps(
  deps: Pick<ImpdDeps, 'clock' | 'background'>,
  lifecycle: Pick<ReturnType<typeof createImpdLifecycle>, 'begin' | 'stopping'>,
  governed: Readonly<{
    imps: { reconcileImps: () => Promise<void> };
    governor: Pick<RamGovernor, 'reconcileInventory'>;
    readVmInventory: () => Promise<readonly FoundCharge[]>;
  }>,
  tableCore: Pick<Awaited<ReturnType<typeof createImpdTables>>['tableCore'], 'recoverClaims'>,
): Promise<void> {
  lifecycle.begin('match');

  await governed.imps.reconcileImps();

  const inventory = await governed.readVmInventory();

  governed.governor.reconcileInventory(inventory);
  lifecycle.begin('claims');

  await tableCore.recoverClaims({
    clock: deps.clock,
    stopping: lifecycle.stopping,
    background: deps.background,
    readBusy: readImpWorkIds,
  });

  lifecycle.begin('afterImps');
}
