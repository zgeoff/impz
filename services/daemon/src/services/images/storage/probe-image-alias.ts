import type { ImpQueries } from '../../../platform/db/open-database';

export async function probeImageAlias(db: ImpQueries, name: string): Promise<boolean> {
  const row = await db
    .selectFrom('image_aliases')
    .select('alias')
    .where('alias', '=', name)
    .executeTakeFirst();

  return row !== undefined;
}
