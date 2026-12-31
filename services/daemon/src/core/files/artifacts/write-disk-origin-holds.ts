import { buildImpDiskHolder } from '../../../platform/db/build-imp-disk-holder';
import type { ImpQueries } from '../../../platform/db/open-database';
import type { StorageBackend } from '../../../vm/storage/storage-backend';

// Only the backend knows which checkpoint a disk made before artifacts was cloned from, so each
// start records what it finds, and retention keeps the checkpoint while the disk needs it.
export async function writeDiskOriginHolds(
  db: ImpQueries,
  storage: Pick<StorageBackend, 'readDiskOrigins'>,
): Promise<void> {
  for (const origin of await storage.readDiskOrigins()) {
    await db
      .insertInto('file_holds')
      .columns(['artifact_id', 'holder'])
      .expression((eb) =>
        eb
          .selectFrom('artifacts')
          .select([
            'artifacts.id as artifact_id',
            eb.val(buildImpDiskHolder(origin.impId)).as('holder'),
          ])
          .where('artifacts.id', '=', origin.checkpointId)
          .where('artifacts.kind', '=', 'checkpoint')
          .where('artifacts.state', '=', 'ready')
          .where((where) =>
            where.exists(
              where.selectFrom('imps').select('imps.id').where('imps.id', '=', origin.impId),
            ),
          ),
      )
      .onConflict((conflict) => conflict.doNothing())
      .execute();
  }
}
