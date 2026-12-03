import type { ImpQueries } from './open-database';
import type { LeaseState } from './slot-lease';

// Returns whether a row of that lease still existed.
export async function writeLeaseState(
  db: ImpQueries,
  leaseId: string,
  state: LeaseState,
): Promise<boolean> {
  const result = await db
    .updateTable('slot_leases')
    .set({ state })
    .where('lease_id', '=', leaseId)
    .executeTakeFirst();

  return result.numUpdatedRows > 0n;
}
