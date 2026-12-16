import type { ImpQueries } from '../../../platform/db/open-database';
import { toArtifact } from './to-artifact';
import type { Artifact, ArtifactHolder, ArtifactKind } from './types';

// the ready artifacts of a kind that a holder holds, oldest first
export async function readHeldArtifacts(
  db: ImpQueries,
  holder: ArtifactHolder,
  kind: ArtifactKind,
): Promise<Artifact[]> {
  const rows = await db
    .selectFrom('artifact_holders')
    .innerJoin('artifacts', 'artifacts.id', 'artifact_holders.artifact_id')
    .selectAll('artifacts')
    .where('artifact_holders.holder', '=', holder)
    .where('artifacts.kind', '=', kind)
    .where('artifacts.state', '=', 'ready')
    .orderBy('artifacts.created_at', 'asc')
    .orderBy('artifacts.id', 'asc')
    .execute();

  return rows.map((row) => toArtifact(row));
}
