import type { LiveGuard } from '../../../api/types';
import type { ImpDatabase } from '../../../platform/db/open-database';

export function removeImageAlias(
  db: ImpDatabase,
  alias: string,
  guard?: LiveGuard,
): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    await guard?.(trx);

    const row = await trx
      .deleteFrom('image_aliases')
      .where('alias', '=', alias)
      .returning('alias')
      .executeTakeFirst();

    return row !== undefined;
  });
}
