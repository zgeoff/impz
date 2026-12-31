import {
  resolveImageArtifactRecord,
  selectImageArtifacts,
} from '../../../platform/db/image-record';
import type { ImageArtifactRecord } from '../../../platform/db/image-record';
import type { ImpQueries } from '../../../platform/db/open-database';

// The images that lost their last name, and that an imp with backup on was made from.
export async function listNamelessImages(db: ImpQueries): Promise<ImageArtifactRecord[]> {
  const rows = await selectImageArtifacts(db)
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('imps')
          .select('imps.id')
          .whereRef('imps.image_artifact_id', '=', 'artifacts.id')
          .where('imps.backup', '=', 1),
      ),
    )
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('file_holds')
            .select('file_holds.artifact_id')
            .whereRef('file_holds.artifact_id', '=', 'artifacts.id')
            .where('file_holds.holder', '=', 'images'),
        ),
      ),
    )
    .orderBy('artifacts.id')
    .execute();

  return rows.map((row) => resolveImageArtifactRecord(row));
}
