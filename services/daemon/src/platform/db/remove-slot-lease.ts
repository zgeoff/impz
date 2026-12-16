import type { ImpQueries } from './open-database';

export async function removeSlotLease(db: ImpQueries, leaseId: string): Promise<void> {
  await db.deleteFrom('slot_leases').where('lease_id', '=', leaseId).execute();
}
