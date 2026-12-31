import { toArtifact } from '../../core/files/artifacts/to-artifact';
import type { Artifact } from '../../core/files/artifacts/types';
import type { ImpQueries } from '../../platform/db/open-database';

export async function readArtifacts(db: ImpQueries): Promise<Artifact[]> {
  const rows = await db
    .selectFrom('artifacts')
    .selectAll()
    .orderBy('created_at')
    .orderBy('id')
    .execute();

  return rows.map((row) => toArtifact(row));
}
