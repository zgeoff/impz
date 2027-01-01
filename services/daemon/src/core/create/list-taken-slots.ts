import type { ImpQueries } from '../../platform/db/open-database';

export async function listTakenSlots(db: ImpQueries): Promise<Set<number>> {
  const imps = await db.selectFrom('imps').select('slot').execute();

  // a lease holds its slot in every state, retiring included, until its release deletes the row
  const leased = await db.selectFrom('slot_leases').select('slot').execute();

  return new Set([...imps, ...leased].map((row) => row.slot));
}
