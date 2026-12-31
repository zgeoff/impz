import { readImageByName } from '../../../platform/db/create-image';
import type { ImageRecord } from '../../../platform/db/image-record';
import type { ImpQueries } from '../../../platform/db/open-database';

export async function readImageByAlias(
  db: ImpQueries,
  alias: string,
): Promise<ImageRecord | undefined> {
  const row = await db
    .selectFrom('image_aliases')
    .select('name')
    .where('alias', '=', alias)
    .executeTakeFirst();

  return row === undefined ? undefined : readImageByName(db, row.name);
}
