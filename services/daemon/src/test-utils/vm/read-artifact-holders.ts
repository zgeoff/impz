import type { ImpQueries } from '../../platform/db/open-database';

export async function readArtifactHolders(db: ImpQueries, artifactId: string): Promise<string[]> {
  const rows = await db
    .selectFrom('file_holds')
    .select('holder')
    .where('artifact_id', '=', artifactId)
    .where('label', 'is', null)
    .orderBy('holder')
    .execute();

  return rows.map((row) => row.holder);
}
