import { readTaggedArtifact } from '../../core/files/artifacts/read-tagged-artifact';
import { buildSleepTag } from '../../core/files/build-sleep-tag';
import type { ImpQueries } from '../../platform/db/open-database';
import { SnapshotMetaSchema } from '../../vm/sleep/snapshot-meta';
import type { SnapshotMeta } from '../../vm/sleep/snapshot-meta';

// the meta of the memory that the imp sleeps on, or null when it has none
export async function readSleepMeta(db: ImpQueries, impId: string): Promise<SnapshotMeta | null> {
  const tagged = await readTaggedArtifact(db, buildSleepTag(impId));

  const parsed = SnapshotMetaSchema.safeParse(tagged?.meta);

  return parsed.success ? parsed.data : null;
}
