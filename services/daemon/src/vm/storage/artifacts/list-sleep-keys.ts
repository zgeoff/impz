import type { ImpQueries } from '../../../platform/db/open-database';

// The storage key of each ready sleep artifact that an imp owns: the memory it sleeps on, which
// carries its `sleep` tag, and the memory that its running guest woke from, which it holds. A fork
// owns the memory that its source made, so the owner is the tag or the hold, not the origin.
export async function listSleepKeys(db: ImpQueries, impId: string): Promise<string[]> {
  const owner = `imp:${impId}`;

  const rows = await db
    .selectFrom('artifacts')
    .select('storage_key')
    .where('kind', '=', 'sleep')
    .where('state', '=', 'ready')
    .where((eb) =>
      eb.or([
        eb.exists(
          eb
            .selectFrom('artifact_tags')
            .select('artifact_tags.artifact_id')
            .whereRef('artifact_tags.artifact_id', '=', 'artifacts.id')
            .where('artifact_tags.scope', '=', owner),
        ),
        eb.exists(
          eb
            .selectFrom('artifact_holders')
            .select('artifact_holders.artifact_id')
            .whereRef('artifact_holders.artifact_id', '=', 'artifacts.id')
            .where('artifact_holders.holder', '=', owner),
        ),
      ]),
    )
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();

  return rows.map((row) => row.storage_key);
}
