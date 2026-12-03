import { buildConflictError } from '../errors/build-not-found-error';
import { readImageByName } from './create-image';
import type { ImageRecord } from './create-image';
import type { ImpDatabase } from './open-database';

// Sets the alias, or moves it when it exists; with `create`, an alias that exists is a conflict.
// It finds no image when the image is missing or the alias is an image's name, and leaves the
// target's last use alone.
export function updateImageAlias(
  db: ImpDatabase,
  alias: string,
  imageName: string,
  write: Readonly<{ create?: boolean }>,
): Promise<ImageRecord | undefined> {
  return db.transaction().execute(async (trx) => {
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

    if (target === undefined || (existing !== undefined && existing.alias_of === null)) {
      return;
    }

    if (existing === undefined) {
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
    } else {
      await trx
        .updateTable('artifact_tags')
        .set({ artifact_id: target.id, alias_of: imageName })
        .where('scope', '=', 'images')
        .where('name', '=', alias)
        .execute();
    }

    return target;
  });
}
