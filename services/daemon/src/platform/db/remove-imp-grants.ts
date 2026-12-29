import type { ImpTransaction } from './with-imp-transaction';

// A staged imp of a move holds no grant of its own, so a move uses this to drop what it wrote. It
// returns the secret of each grant it removed, by name.
export async function removeImpGrants(db: ImpTransaction, impId: string): Promise<string[]> {
  const removed = await db
    .deleteFrom('grants')
    .where('imp_id', '=', impId)
    .returning('secret_name')
    .execute();

  return removed.map((row) => row.secret_name).toSorted();
}
