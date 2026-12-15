import type { GithubAppConfig, GrantFilter, GrantScope } from '@impz/api';
import type { ImpQueries } from './open-database';
import { parseRepoPins } from './parse-repo-pins';
import { parseFilter, parseGithubApp, parseScope } from './parse-secret-columns';
import type { RepoPin } from './types';

export interface ScopedGrantRow {
  readonly secretName: string;
  readonly filter: GrantFilter | null;
  readonly scope: GrantScope;
  readonly githubApp: GithubAppConfig;
  readonly repoPins: RepoPin[] | null;
}

// One statement reads each scoped grant with the binding of the secret it was made for, so a
// rebind between two reads cannot pair an old grant with a new binding.
export async function listScopedGrants(db: ImpQueries, impId: string): Promise<ScopedGrantRow[]> {
  const rows = await db
    .selectFrom('grants')
    .innerJoin('secrets', (join) =>
      join
        .onRef('secrets.name', '=', 'grants.secret_name')
        .onRef('secrets.generation', '=', 'grants.secret_generation'),
    )
    .select([
      'grants.secret_name',
      'grants.filter',
      'grants.scope',
      'grants.repo_pins',
      'secrets.github_app',
    ])
    .where('grants.imp_id', '=', impId)
    .where('grants.scope', 'is not', null)
    .orderBy('grants.secret_name')
    .execute();

  return rows.flatMap((row) => {
    const scope = parseScope(row.scope);
    const githubApp = parseGithubApp(row.github_app);

    return scope === null || githubApp === null
      ? []
      : [
          {
            secretName: row.secret_name,
            filter: parseFilter(row.filter),
            scope,
            githubApp,
            repoPins: parseRepoPins(row.repo_pins),
          },
        ];
  });
}
