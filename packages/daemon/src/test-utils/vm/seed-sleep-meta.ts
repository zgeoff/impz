import type { ImpDatabase } from '../../platform/db/open-database';
import { buildSleepTag } from '../../vm/sleep/create-sleep-memory';
import { encodeSnapshotMeta } from '../../vm/sleep/snapshot-meta';
import type { SnapshotMeta } from '../../vm/sleep/snapshot-meta';
import { readTaggedArtifact } from '../../vm/storage/artifacts/read-tagged-artifact';

// Replaces the meta of the memory that the imp sleeps on, to make an old or foreign snapshot. The
// service has no call that changes a committed artifact's meta, so the row is written directly.
export async function seedSleepMeta(
  db: ImpDatabase,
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
