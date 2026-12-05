import type { ImpQueries } from '../../../platform/db/open-database';

// The storage key of each ready sleep artifact that an imp made: the memory it sleeps on and the
// memory that its running guest woke from
export async function listSleepKeys(db: ImpQueries, impId: string): Promise<string[]> {
  const rows = await db
    .selectFrom('artifacts')
    .select('storage_key')
    .where('kind', '=', 'sleep')
    .where('origin_imp_id', '=', impId)
    .where('state', '=', 'ready')
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();

  return rows.map((row) => row.storage_key);
}
