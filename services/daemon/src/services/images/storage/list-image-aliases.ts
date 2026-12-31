import type { ImpQueries } from '../../../platform/db/open-database';

// each name's aliases, sorted; a name with none has no entry
export async function listImageAliases(
  db: ImpQueries,
  names: readonly string[],
): Promise<Map<string, string[]>> {
  const aliases = new Map<string, string[]>();

  if (names.length === 0) {
    return aliases;
  }

  const rows = await db
    .selectFrom('image_aliases')
    .select(['alias', 'name'])
    .where('name', 'in', names)
    .orderBy('alias')
    .execute();

  for (const row of rows) {
    aliases.set(row.name, [...(aliases.get(row.name) ?? []), row.alias]);
  }

  return aliases;
}
