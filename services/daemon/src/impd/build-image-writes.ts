import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import { removeImageName } from '../services/images/storage/remove-image-name';
import { writeImageName } from '../services/images/storage/write-image-name';
import type { ImageWrites } from '../services/images/types';
import { buildImageStore } from './build-image-store';

// The rows that the images service reads and writes in one transaction
export function buildImageWrites(trx: ImpTransaction): ImageWrites {
  return {
    ...buildImageStore(trx),
    queries: trx,
    writeImageName: (filesID, name, detail) => writeImageName(trx, filesID, name, detail),
    removeImageName: (filesID, name) => removeImageName(trx, filesID, name),
    listNameRefs: async (filesID) => {
      const names = await trx
        .selectFrom('file_holds')
        .innerJoin('image_names', 'image_names.name', 'file_holds.label')
        .select('image_names.ref')
        .where('file_holds.artifact_id', '=', filesID)
        .where('file_holds.holder', '=', 'images')
        .execute();

      return names.map((held) => held.ref);
    },
    writeImageAlias: async (alias, name) => {
      await trx
        .insertInto('image_aliases')
        .values({ alias, name })
        .onConflict((conflict) => conflict.column('alias').doUpdateSet({ name }))
        .execute();
    },
    removeImageAlias: async (alias) => {
      const row = await trx
        .deleteFrom('image_aliases')
        .where('alias', '=', alias)
        .returning('alias')
        .executeTakeFirst();

      return row !== undefined;
    },
    writeImagePin: async (filesID, subject) => {
      await trx
        .insertInto('file_holds')
        .values({ artifact_id: filesID, holder: `pin:${subject}` })
        .onConflict((conflict) => conflict.doNothing())
        .execute();
    },
    removeImagePins: async (filesID, subject) => {
      await trx
        .deleteFrom('file_holds')
        .where('artifact_id', '=', filesID)
        .where((eb) =>
          subject === null ? eb('holder', 'like', 'pin:%') : eb('holder', '=', `pin:${subject}`),
        )
        .execute();
    },
  };
}
