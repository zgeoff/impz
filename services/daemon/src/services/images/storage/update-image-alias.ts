import { readImageByName } from '../../../platform/db/create-image';
import type { ImageRecord } from '../../../platform/db/image-record';
import type { ImpDatabase } from '../../../platform/db/open-database';
import type { LiveGuard } from '../../../platform/db/types';
import { buildConflictError } from '../../../platform/errors/build-not-found-error';

// Sets the alias, or moves it when it exists; with `create`, an alias that exists is a conflict.
// It finds no image when the image is missing or the alias is an image's name, and leaves the
// target's last use alone.
export function updateImageAlias(
  db: ImpDatabase,
  alias: string,
  imageName: string,
  write: Readonly<{ create?: boolean; guard?: LiveGuard }>,
): Promise<ImageRecord | undefined> {
  return db.transaction().execute(async (trx) => {
    await write.guard?.(trx);

    const existing = await trx
      .selectFrom('artifact_tags')
      .select('alias_of')
      .where('scope', '=', 'images')
      .where('name', '=', alias)
      .executeTakeFirst();

    if (write.create === true && existing !== undefined && existing.alias_of !== null) {
      throw buildConflictError('image', alias, `alias ${alias} exists; it was not moved`);
    }

    const target = await readImageByName(trx, imageName);

    const isSettable =
      target !== undefined && (existing === undefined || existing.alias_of !== null);

    if (isSettable && existing === undefined) {
      await trx
        .insertInto('artifact_tags')
        .values({
          scope: 'images',
          name: alias,
          artifact_id: target.id,
          alias_of: imageName,
          ref: null,
          created_at: null,
        })
        .execute();
    } else if (isSettable) {
      await trx
        .updateTable('artifact_tags')
        .set({ artifact_id: target.id, alias_of: imageName })
        .where('scope', '=', 'images')
        .where('name', '=', alias)
        .execute();
    }

    return isSettable ? target : undefined;
  });
}
