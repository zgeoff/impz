import type { ImpQueries } from '../../platform/db/open-database';
import { toArtifact } from '../../vm/storage/artifacts/to-artifact';
import type { Artifact } from '../../vm/storage/artifacts/types';

export async function readArtifacts(db: ImpQueries): Promise<Artifact[]> {
  const rows = await db
    .selectFrom('artifacts')
    .selectAll()
    .orderBy('created_at')
    .orderBy('id')
    .execute();

  return rows.map((row) => toArtifact(row));
}
