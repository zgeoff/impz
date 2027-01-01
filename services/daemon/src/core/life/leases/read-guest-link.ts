import type { ImpQueries } from '../../../platform/db/open-database';
import { GuestLinkSchema } from '../../drivers/network/guest-link-schema';
import type { GuestLink } from '../../drivers/network/slot-lease';

// The inside link that the imp's memory holds; null for an imp from before leases.
export async function readGuestLink(db: ImpQueries, impId: string): Promise<GuestLink | null> {
  const row = await db
    .selectFrom('imps')
    .select('guest_link')
    .where('id', '=', impId)
    .executeTakeFirst();

  return row?.guest_link === null || row === undefined
    ? null
    : GuestLinkSchema.parse(JSON.parse(row.guest_link));
}
