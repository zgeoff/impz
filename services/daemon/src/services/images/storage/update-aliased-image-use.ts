import { readImageByName } from '../../../platform/db/create-image';
import type { ImageRecord } from '../../../platform/db/image-record';
import type { ImpDatabase } from '../../../platform/db/open-database';

// records the target's use and reads it in one transaction, so an eviction either sees the use and
// keeps the image, or removed it first and the read finds nothing
export function updateAliasedImageUse(
  db: ImpDatabase,
  alias: string,
  atMs: number,
): Promise<ImageRecord | undefined> {
  return db.transaction().execute(async (trx) => {
    const tag = await trx
      .selectFrom('artifact_tags')
      .select(['artifact_id', 'alias_of'])
      .where('scope', '=', 'images')
      .where('name', '=', alias)
      .where('alias_of', 'is not', null)
      .executeTakeFirst();

    const target = tag?.alias_of ?? null;

    if (tag !== undefined && target !== null) {
      await trx
        .updateTable('artifacts')
        .set((eb) => ({ last_used_at: eb.fn<number>('max', ['last_used_at', eb.val(atMs)]) }))
        .where('id', '=', tag.artifact_id)
        .execute();
    }

    return target === null ? undefined : readImageByName(trx, target);
  });
}
