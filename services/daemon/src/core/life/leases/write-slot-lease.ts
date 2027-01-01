import type { ImpQueries } from '../../../platform/db/open-database';
import type { SlotLease } from '../../drivers/network/slot-lease';
import { writeGuestLink } from './write-guest-link';

// Writes the lease row and the imp's stored link together; run it in a transaction.
export async function writeSlotLease(db: ImpQueries, lease: Readonly<SlotLease>): Promise<void> {
  await db
    .insertInto('slot_leases')
    .values({
      slot: lease.slot,
      imp_id: lease.impId,
      lease_id: lease.leaseId,
      state: lease.state,
      outside_ip: lease.outsideIp,
      outside_ip6: lease.outsideIp6,
      link: JSON.stringify(lease.link),
      attachment: JSON.stringify(lease.attachment),
    })
    .execute();

  await writeGuestLink(db, lease.impId, lease.link);
}
