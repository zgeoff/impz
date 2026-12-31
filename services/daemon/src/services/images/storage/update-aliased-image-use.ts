import { updateImageUse } from '../../../platform/db/create-image';
import type { ImageRecord } from '../../../platform/db/image-record';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { readImageByAlias } from './read-image-by-alias';

// records the target's use and reads it in one transaction, so an eviction either sees the use and
// keeps the image, or removed it first and the read finds nothing
export function updateAliasedImageUse(
  db: ImpDatabase,
  alias: string,
  atMs: number,
): Promise<ImageRecord | undefined> {
  return db.transaction().execute(async (trx) => {
    const image = await readImageByAlias(trx, alias);

    if (image !== undefined) {
      await updateImageUse(trx, 'id', [image.id], atMs);
    }

    return image;
  });
}
