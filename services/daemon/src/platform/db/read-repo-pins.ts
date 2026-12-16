import type { ImpQueries } from './open-database';
import { parseRepoPins } from './parse-repo-pins';
import type { RepoPin } from './types';

export async function readRepoPins(
  db: ImpQueries,
  impId: string,
  secretName: string,
): Promise<RepoPin[] | null> {
  const row = await db
    .selectFrom('grants')
    .select('repo_pins')
    .where('imp_id', '=', impId)
    .where('secret_name', '=', secretName)
    .executeTakeFirst();

  return parseRepoPins(row?.repo_pins ?? null);
}
