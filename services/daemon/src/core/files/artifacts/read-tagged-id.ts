import type { ImpQueries } from '../../../platform/db/open-database';
import type { StoredTag } from './types';

// The ID of the artifact that a tag names, or null while it names none.
export async function readTaggedID(
  db: ImpQueries,
  tag: Readonly<StoredTag>,
): Promise<string | null> {
  const held = await db
    .selectFrom('file_holds')
    .select('artifact_id')
    .where('holder', '=', tag.scope)
    .where('label', '=', tag.name)
    .executeTakeFirst();

  return held?.artifact_id ?? null;
}
