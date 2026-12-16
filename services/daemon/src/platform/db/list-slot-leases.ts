import type { ImpQueries } from './open-database';
import type { SlotLease } from './slot-lease';
import { toSlotLease } from './to-slot-lease';

export async function listSlotLeases(db: ImpQueries): Promise<SlotLease[]> {
  const rows = await db.selectFrom('slot_leases').selectAll().orderBy('slot').execute();

  return rows.map((row) => toSlotLease(row));
}
