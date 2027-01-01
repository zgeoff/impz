import type { ImpQueries } from '../../../platform/db/open-database';
import { buildImpDiskHolder } from '../../files/artifacts/build-imp-disk-holder';

// The files that the imp's disk was cloned from, which it holds apart from any other hold it has
export async function readDiskHeldArtifactIds(db: ImpQueries, impId: string): Promise<string[]> {
  const rows = await db
    .selectFrom('file_holds')
    .select('artifact_id')
    .where('holder', '=', buildImpDiskHolder(impId))
    .where('label', 'is', null)
    .execute();

  return rows.map((row) => row.artifact_id);
}
