import { readTaggedArtifact } from '../../core/files/artifacts/read-tagged-artifact';
import { buildSleepTag } from '../../core/files/build-sleep-tag';
import { SnapshotMetaSchema } from '../../core/life/saved-memory/snapshot-meta';
import type { SnapshotMeta } from '../../core/life/saved-memory/snapshot-meta';
import type { ImpQueries } from '../../platform/db/open-database';

// the meta of the memory that the imp sleeps on, or null when it has none
export async function readSleepMeta(db: ImpQueries, impId: string): Promise<SnapshotMeta | null> {
  const tagged = await readTaggedArtifact(db, buildSleepTag(impId));

  const parsed = SnapshotMetaSchema.safeParse(tagged?.meta);

  return parsed.success ? parsed.data : null;
}
