import type { ImpQueries } from '../../../platform/db/open-database';

// A pin that no name is left to unpin would keep the files for good, so it goes with the last name.
export async function dropUnnamedImagePins(db: ImpQueries, id: string): Promise<void> {
  const remaining = await db
    .selectFrom('artifact_tags')
    .select('name')
    .where('artifact_id', '=', id)
    .where('scope', '=', 'images')
    .executeTakeFirst();

  if (remaining === undefined) {
    await db
      .deleteFrom('file_holds')
      .where('artifact_id', '=', id)
      .where('holder', 'like', 'pin:%')
      .execute();
  }
}
