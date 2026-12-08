import type { ImpQueries } from '../../platform/db/open-database';
import { collectIndexArtifactIDs } from './collect-index-artifact-ids';
import { OciIndexSchema } from './oci-index-schema';

// Drops the holder's hold on each artifact that the set's index names, and on no other artifact,
// because an ordinary holder such as `pin:keep` can hold artifacts that no set names.
export async function removeSetHolds(
  db: ImpQueries,
  stored: Readonly<{ index_json: string; holder: string }>,
): Promise<void> {
  const index = OciIndexSchema.parse(JSON.parse(stored.index_json));
  const artifactIds = collectIndexArtifactIDs(index);

  if (artifactIds.length === 0) {
    return;
  }

  await db
    .deleteFrom('artifact_holders')
    .where('holder', '=', stored.holder)
    .where('artifact_id', 'in', artifactIds)
    .execute();
}
