import type { ImpQueries } from './open-database';

export async function removeImageAlias(db: ImpQueries, alias: string): Promise<boolean> {
  const row = await db
    .deleteFrom('artifact_tags')
    .where('scope', '=', 'images')
    .where('name', '=', alias)
    .where('alias_of', 'is not', null)
    .returning('name')
    .executeTakeFirst();

  return row !== undefined;
}
