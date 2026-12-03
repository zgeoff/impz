import type { ImpQueries } from '../../../platform/db/open-database';

export async function readArtifactHolders(db: ImpQueries, artifactId: string): Promise<string[]> {
  const rows = await db
    .selectFrom('artifact_holders')
    .select('holder')
    .where('artifact_id', '=', artifactId)
    .orderBy('holder')
    .execute();

  return rows.map((row) => row.holder);
}
