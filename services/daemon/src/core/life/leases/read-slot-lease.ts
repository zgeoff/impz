import type { ImpQueries } from '../../../platform/db/open-database';
import type { SlotLease } from '../../drivers/network/slot-lease';
import { toSlotLease } from './to-slot-lease';

type LeaseKey =
  | { readonly slot: number }
  | { readonly impId: string }
  | { readonly outsideIp: string }
  | { readonly leaseId: string };

// A lease in any state: the callers that need only an open one filter it.
export async function readSlotLease(
  db: ImpQueries,
  by: Readonly<LeaseKey>,
): Promise<SlotLease | null> {
  const query = db.selectFrom('slot_leases').selectAll();

  if ('slot' in by) {
    const row = await query.where('slot', '=', by.slot).executeTakeFirst();

    return toLeaseOrNull(row);
  }

  if ('impId' in by) {
    const row = await query.where('imp_id', '=', by.impId).executeTakeFirst();

    return toLeaseOrNull(row);
  }

  if ('outsideIp' in by) {
    const row = await query.where('outside_ip', '=', by.outsideIp).executeTakeFirst();

    return toLeaseOrNull(row);
  }

  const row = await query.where('lease_id', '=', by.leaseId).executeTakeFirst();

  return toLeaseOrNull(row);
}

function toLeaseOrNull(row: Parameters<typeof toSlotLease>[0] | undefined): SlotLease | null {
  return row === undefined ? null : toSlotLease(row);
}
