import type { ImpDatabase } from '../../../platform/db/open-database';
import type { LiveGuard } from '../../../platform/db/types';

export function removeImageAlias(
  db: ImpDatabase,
  alias: string,
  guard?: LiveGuard,
): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    await guard?.(trx);

    const row = await trx
      .deleteFrom('artifact_tags')
      .where('scope', '=', 'images')
      .where('name', '=', alias)
      .where('alias_of', 'is not', null)
      .returning('name')
      .executeTakeFirst();

    return row !== undefined;
  });
}
