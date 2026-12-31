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
    .selectFrom('artifact_tags')
    .select(['name', 'alias_of'])
    .where('scope', '=', 'images')
    .where('alias_of', 'in', names)
    .orderBy('name')
    .execute();

  for (const row of rows) {
    const target = row.alias_of ?? '';

    aliases.set(target, [...(aliases.get(target) ?? []), row.name]);
  }

  return aliases;
}
