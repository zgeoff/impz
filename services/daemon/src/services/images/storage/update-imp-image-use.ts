import type { ImpQueries } from '../../../platform/db/open-database';

// An imp uses the image that it names, so a pass records each as just used.
export async function updateImpImageUse(db: ImpQueries, at: number): Promise<void> {
  await db
    .updateTable('image_file_metadata')
    .set({ last_used_at: at })
    .where('last_used_at', '<', at)
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('file_holds')
          .innerJoin('imps', 'imps.image_name', 'file_holds.label')
          .select('file_holds.artifact_id')
          .whereRef('file_holds.artifact_id', '=', 'image_file_metadata.files_id')
          .where('file_holds.holder', '=', 'images'),
      ),
    )
    .execute();
}
