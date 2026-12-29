import type { ImpDatabase } from '../../platform/db/open-database';

export async function seedLegacyNativeArtifact(
  db: ImpDatabase,
  id: string,
  digest: string,
): Promise<void> {
  await db
    .insertInto('artifacts')
    .values({
      id,
      kind: 'move-disk',
      origin_imp_id: null,
      parent_id: null,
      storage_key: id,
      digest,
      part_digests: null,
      source_digest: null,
      seal_error: null,
      seal_retry_at: null,
      state: 'ready',
      parts: JSON.stringify(['zfs-stream']),
      meta: null,
      size_bytes: 4,
      created_at: 0,
      last_used_at: 0,
    })
    .execute();
}
