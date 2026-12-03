import type { ImpQueries } from './open-database';

export async function probeImageAlias(db: ImpQueries, name: string): Promise<boolean> {
  const row = await db
    .selectFrom('artifact_tags')
    .select('name')
    .where('scope', '=', 'images')
    .where('name', '=', name)
    .where('alias_of', 'is not', null)
    .executeTakeFirst();

  return row !== undefined;
}
