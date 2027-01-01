import type { ImpQueries } from '../../../platform/db/open-database';
import type { SlotLease } from '../../drivers/network/slot-lease';
import { toSlotLease } from './to-slot-lease';

export async function listSlotLeases(db: ImpQueries): Promise<SlotLease[]> {
  const rows = await db.selectFrom('slot_leases').selectAll().orderBy('slot').execute();

  return rows.map((row) => toSlotLease(row));
}
