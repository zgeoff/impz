import type { Principal } from '../principal/types';
import { readImageByName } from './create-image';
import type { ImageRecord } from './create-image';
import type { ImpDatabase } from './open-database';
import { requireLiveCredential } from './require-live-credential';

// records the target's use and reads it in one transaction, so an eviction either sees the use and
// keeps the image, or removed it first and the read finds nothing
export function updateAliasedImageUse(
  db: ImpDatabase,
  alias: string,
  atMs: number,
  caller?: Readonly<Principal>,
): Promise<ImageRecord | undefined> {
  return db.transaction().execute(async (trx) => {
    if (caller !== undefined) {
      await requireLiveCredential(trx, caller, atMs);
    }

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
