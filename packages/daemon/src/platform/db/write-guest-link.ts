import type { ImpQueries } from './open-database';
import type { GuestLink } from './slot-lease';

// Stores the inside link that the imp's memory holds.
export async function writeGuestLink(
  db: ImpQueries,
  impId: string,
  link: Readonly<GuestLink>,
): Promise<void> {
  await db
    .updateTable('imps')
    .set({ guest_link: JSON.stringify(link) })
    .where('id', '=', impId)
    .execute();
}
