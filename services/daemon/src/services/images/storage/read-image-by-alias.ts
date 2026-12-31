import { readImageByName } from '../../../platform/db/create-image';
import type { ImageRecord } from '../../../platform/db/image-record';
import type { ImpQueries } from '../../../platform/db/open-database';

export async function readImageByAlias(
  db: ImpQueries,
  alias: string,
): Promise<ImageRecord | undefined> {
  const tag = await db
    .selectFrom('artifact_tags')
    .select('alias_of')
    .where('scope', '=', 'images')
    .where('name', '=', alias)
    .where('alias_of', 'is not', null)
    .executeTakeFirst();

  if (tag === undefined || tag.alias_of === null) {
    return undefined;
  }

  return readImageByName(db, tag.alias_of);
}
