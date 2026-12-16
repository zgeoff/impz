import type { ImpDatabase } from '../../platform/db/open-database';

// Leaves every artifact as one sealed before impd stored part digests: a digest, and none for its
// parts.
export async function seedMissingPartDigests(db: ImpDatabase): Promise<void> {
  await db.updateTable('artifacts').set({ part_digests: null }).execute();
}
