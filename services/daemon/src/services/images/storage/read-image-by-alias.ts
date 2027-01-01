import type { ImpQueries } from '../../../platform/db/open-database';
import { readImageByName } from './create-image';
import type { ImageRecord } from './image-record';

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
