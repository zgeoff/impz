import { buildImpDiskHolder } from '../../../platform/db/build-imp-disk-holder';
import type { ImpQueries } from '../../../platform/db/open-database';

// The files that the imp's disk was cloned from, which it holds apart from any other hold it has
export async function readDiskHeldArtifactIds(db: ImpQueries, impId: string): Promise<string[]> {
  const rows = await db
    .selectFrom('artifact_holders')
    .select('artifact_id')
    .where('holder', '=', buildImpDiskHolder(impId))
    .execute();

  return rows.map((row) => row.artifact_id);
}
