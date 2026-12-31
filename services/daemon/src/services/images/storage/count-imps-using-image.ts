import type { ImpQueries } from '../../../platform/db/open-database';

// the imps that were made from an image of this name
export async function countImpsUsingImage(db: ImpQueries, name: string): Promise<number> {
  const row = await db
    .selectFrom('imps')
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where('image_name', '=', name)
    .executeTakeFirstOrThrow();

  return row.count;
}
