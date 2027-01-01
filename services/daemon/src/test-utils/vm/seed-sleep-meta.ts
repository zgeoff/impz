import { readTaggedArtifact } from '../../core/files/artifacts/read-tagged-artifact';
import { buildSleepTag } from '../../core/files/build-sleep-tag';
import { encodeSnapshotMeta } from '../../core/life/saved-memory/snapshot-meta';
import type { SnapshotMeta } from '../../core/life/saved-memory/snapshot-meta';
import type { ImpQueries } from '../../platform/db/open-database';

// Replaces the meta of the memory that the imp sleeps on, to make an old or foreign snapshot. The
// service has no call that changes a committed artifact's meta, so the row is written directly.
export async function seedSleepMeta(
  db: ImpQueries,
  impId: string,
  meta: Readonly<SnapshotMeta>,
): Promise<void> {
  const tagged = await readTaggedArtifact(db, buildSleepTag(impId));

  if (tagged === undefined) {
    throw new Error(`${impId} sleeps on no memory`);
  }

  await db
    .updateTable('artifacts')
    .set({ meta: JSON.stringify(encodeSnapshotMeta(meta)) })
    .where('id', '=', tagged.id)
    .execute();
}
