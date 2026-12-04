import type { ImpDatabase } from '../../platform/db/open-database';
import { buildSleepTag } from '../../vm/sleep/create-sleep-memory';
import { SnapshotMetaSchema } from '../../vm/sleep/snapshot-meta';
import type { SnapshotMeta } from '../../vm/sleep/snapshot-meta';
import { readTaggedArtifact } from '../../vm/storage/artifacts/read-tagged-artifact';

// the meta of the memory that the imp sleeps on, or null when it has none
export async function readSleepMeta(db: ImpDatabase, impId: string): Promise<SnapshotMeta | null> {
  const tagged = await readTaggedArtifact(db, buildSleepTag(impId));

  const parsed = SnapshotMetaSchema.safeParse(tagged?.meta);

  return parsed.success ? parsed.data : null;
}
