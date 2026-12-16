import type { ImpQueries } from './open-database';
import type { NetAttachment } from './slot-lease';

// Returns whether a row of that lease still existed.
export async function writeLeaseAttachment(
  db: ImpQueries,
  leaseId: string,
  attachment: NetAttachment,
): Promise<boolean> {
  const result = await db
    .updateTable('slot_leases')
    .set({ attachment: JSON.stringify(attachment) })
    .where('lease_id', '=', leaseId)
    .executeTakeFirst();

  return result.numUpdatedRows > 0n;
}
