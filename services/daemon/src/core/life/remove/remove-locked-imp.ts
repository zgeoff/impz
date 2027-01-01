import { withImpTransaction } from '../../../platform/db/with-imp-transaction';
import { requireHeldClaim } from '../../claims/require-held-claim';
import type { HeldRecord } from '../../turns/types';
import { removeImpDisk } from './remove-imp-disk';
import { removeImpRow } from './remove-imp-row';
import { stopLockedImp } from './stop-locked-imp';
import type { ImpRemovalCalls } from './types';

// Removes the imp and all it uses: its VM, jail, cgroup, slot, files, RAM and row. It takes an imp
// in any state, one that was never finished included. The turn must hold the claim of a claimed imp.
export async function removeLockedImp(calls: ImpRemovalCalls, imp: HeldRecord): Promise<void> {
  await requireHeldClaim(calls.db, imp, 'remove');
  await stopLockedImp(calls, imp);

  await calls.guestNetwork.leaveSlot(imp.id);

  await removeImpDisk(calls, imp.id);

  await withImpTransaction(calls.db, async (trx, at) => {
    await requireHeldClaim(trx, imp, 'remove');
    await removeImpRow(trx, imp.id, at);
  });
}
