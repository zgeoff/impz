import type { ImpQueries } from '../../../platform/db/open-database';

export async function readPendingArtifactRemovals(db: ImpQueries): Promise<string[]> {
  const rows = await db
    .selectFrom('artifacts')
    .select('id')
    .where((eb) => {
      const holds = eb
        .selectFrom('file_holds')
        .select('artifact_id')
        .whereRef('artifact_id', '=', 'artifacts.id');

      const unheld = eb.not(eb.exists(holds));

      return eb.or([eb('state', '=', 'removing'), unheld]);
    })
    .where((eb) => {
      const children = eb
        .selectFrom('artifacts as child')
        .select('child.id')
        .whereRef('child.parent_id', '=', 'artifacts.id');

      return eb.not(eb.exists(children));
    })
    .orderBy('id')
    .execute();

  return rows.map((row) => row.id);
}
