import { buildConflictError } from '../errors/build-not-found-error';
import { toImageRecord } from './create-image';
import type { ImageRecord } from './create-image';
import type { ImpDatabase } from './open-database';

// Sets the alias, or moves it when it exists; with `create`, an alias that exists is a conflict.
// The statement finds no row when the image is missing or the alias is an image's name, and leaves
// the target's last use alone.
export function updateImageAlias(
  db: ImpDatabase,
  alias: string,
  imageName: string,
  write: Readonly<{ atMs: number; create?: boolean }>,
): Promise<ImageRecord | undefined> {
  return db.transaction().execute(async (trx) => {
    if (write.create === true) {
      const existing = await trx
        .selectFrom('image_aliases')
        .select('name')
        .where('name', '=', alias)
        .executeTakeFirst();

      if (existing !== undefined) {
        throw buildConflictError('image', alias, `alias ${alias} exists; it was not moved`);
      }
    }

    const written = await trx
      .insertInto('image_aliases')
      .columns(['name', 'image_id', 'updated_at'])
      .expression((eb) =>
        eb
          .selectFrom('images')
          .select([
            eb.val(alias).as('name'),
            'images.id as image_id',
            eb.val(write.atMs).as('updated_at'),
          ])
          .where('images.name', '=', imageName)
          .where((inner) =>
            inner.not(
              inner.exists(
                inner
                  .selectFrom('images as taken')
                  .select('taken.id')
                  .where('taken.name', '=', alias),
              ),
            ),
          ),
      )
      .onConflict((conflict) =>
        conflict.column('name').doUpdateSet((eb) => ({
          image_id: eb.ref('excluded.image_id'),
          updated_at: eb.ref('excluded.updated_at'),
        })),
      )
      .returning('image_id')
      .executeTakeFirst();

    const row =
      written === undefined
        ? undefined
        : await trx
            .selectFrom('images')
            .selectAll()
            .where('id', '=', written.image_id)
            .executeTakeFirst();

    return row === undefined ? undefined : toImageRecord(row);
  });
}
