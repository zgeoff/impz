import type { ImpQueries } from '../../../platform/db/open-database';
import { checkHeldClaim } from '../../claims/check-held-claim';
import { RefusalError } from '../../errors/refusal-error';
import { withImpTransaction } from '../../rows/with-imp-transaction';
import type { HeldRecord } from '../../turns/types';
import { removeImpDisk } from './remove-imp-disk';
import { removeImpRow } from './remove-imp-row';
import { stopLockedImp } from './stop-locked-imp';
import type { ImpRemovalCalls } from './types';

// Removes the imp and all it uses: its VM, jail, cgroup, slot, files, RAM and row. It takes an imp
// in any state, one that was never finished included. The turn must hold the claim of a claimed imp.
export async function removeLockedImp(calls: ImpRemovalCalls, imp: HeldRecord): Promise<void> {
  await requireHeldClaim(calls.db, imp);
  await stopLockedImp(calls, imp);

  await calls.guestNetwork.leaveSlot(imp.id);

  await removeImpDisk(calls, imp.id);

  await withImpTransaction(calls.db, async (trx, at) => {
    await requireHeldClaim(trx, imp);
    await removeImpRow(trx, imp.id, at);
  });
}

async function requireHeldClaim(db: ImpQueries, imp: HeldRecord): Promise<void> {
  const refused = await checkHeldClaim(db, imp, 'remove');

  if (refused !== null) {
    throw new RefusalError(refused);
  }
}
