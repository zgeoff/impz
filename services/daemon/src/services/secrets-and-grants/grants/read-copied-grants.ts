import type { Trx } from '../../../core/tables/types';
import { listLiveGrants } from '../storage/list-live-grants';
import { parseRepoPins } from '../storage/parse-repo-pins';
import { parseFilter, parseGithubApp, parseScope } from '../storage/parse-secret-columns';
import type { SecretTableSource } from '../storage/types';
import { collectGrantLists } from './collect-grant-lists';
import type { CopiedGrants } from './types';

// The live grants of an imp as a move or a backup carries them, each scoped one with the binding of
// the secret it was made for.
export async function readCopiedGrants(
  source: SecretTableSource,
  impID: string,
  trx?: Trx,
): Promise<CopiedGrants> {
  const live = await listLiveGrants(source, impID, trx);

  const entries = live.map((entry) => ({
    secret: entry.secret.name,
    kind: entry.secret.kind,
    filter: parseFilter(entry.grant.filter),
    scope: parseScope(entry.grant.scope),
    githubApp: parseGithubApp(entry.secret.github_app),
    repoPins: parseRepoPins(entry.grant.repo_pins),
  }));

  const githubAppSecrets = new Set(
    entries.filter((entry) => entry.kind === 'github-app').map((entry) => entry.secret),
  );

  return {
    ...collectGrantLists(entries, githubAppSecrets),
    scopedGrants: entries.flatMap((entry) =>
      entry.scope === null || entry.githubApp === null
        ? []
        : [
            {
              secret: entry.secret,
              filter: entry.filter,
              scope: entry.scope,
              clientId: entry.githubApp.clientId,
              permissions: entry.githubApp.permissions ?? null,
              repoPins: entry.repoPins,
            },
          ],
    ),
  };
}
