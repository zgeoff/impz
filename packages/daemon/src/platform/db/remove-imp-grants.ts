import type { ImpDatabase } from './open-database';

// A staged imp of a move holds no grant of its own, so a rerun of the create step uses this to drop
// what an earlier run wrote.
export async function removeImpGrants(db: ImpDatabase, impId: string): Promise<void> {
  await db.deleteFrom('grants').where('imp_id', '=', impId).execute();
}
