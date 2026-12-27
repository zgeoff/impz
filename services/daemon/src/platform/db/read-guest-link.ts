import { GuestLinkSchema } from '../guest-link-schema';
import type { ImpQueries } from './open-database';
import type { GuestLink } from './slot-lease';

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
