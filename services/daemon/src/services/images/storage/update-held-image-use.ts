import type { ImpQueries } from '../../../platform/db/open-database';

// An imp that holds an image uses it, so a pass records each as just used.
export async function updateHeldImageUse(db: ImpQueries, at: number): Promise<void> {
  await db
    .updateTable('image_file_metadata')
    .set({ last_used_at: at })
    .where('last_used_at', '<', at)
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('artifact_holders')
          .select('artifact_holders.artifact_id')
          .whereRef('artifact_holders.artifact_id', '=', 'image_file_metadata.files_id')
          .where('artifact_holders.holder', 'like', 'imp:%'),
      ),
    )
    .execute();
}
