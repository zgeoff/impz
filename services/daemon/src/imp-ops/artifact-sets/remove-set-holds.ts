import { collectIndexArtifactIDs } from '../../features/moves/sets/collect-index-artifact-ids';
import { OciIndexSchema } from '../../features/moves/sets/oci-index-schema';
import type { ImpQueries } from '../../platform/db/open-database';

// Drops the holder's hold on each artifact that the set's index names, and on no other artifact:
// an ordinary holder such as `pin:keep` can hold artifacts that no set names, and another set that
// shares the holder keeps the hold on each artifact it names too.
export async function removeSetHolds(
  db: ImpQueries,
  stored: Readonly<{ name: string; index_json: string; holder: string }>,
): Promise<void> {
  const own = collectIndexArtifactIDs(OciIndexSchema.parse(JSON.parse(stored.index_json)));

  const siblings = await db
    .selectFrom('set_indexes')
    .select('index_json')
    .where('holder', '=', stored.holder)
    .where('name', '!=', stored.name)
    .execute();

  const kept = new Set(
    siblings.flatMap((sibling) =>
      collectIndexArtifactIDs(OciIndexSchema.parse(JSON.parse(sibling.index_json))),
    ),
  );

  const artifactIds = own.filter((artifactId) => !kept.has(artifactId));

  if (artifactIds.length === 0) {
    return;
  }

  await db
    .deleteFrom('artifact_holders')
    .where('holder', '=', stored.holder)
    .where('artifact_id', 'in', artifactIds)
    .execute();
}
