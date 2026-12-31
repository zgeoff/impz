import type { Trx } from '../../../core/tables/types';
import { listLiveGrants } from './list-live-grants';
import {
  parseEnv,
  parseFilter,
  parseGithubApp,
  parseKind,
  parseRules,
  parseScope,
} from './parse-secret-columns';
import type { GrantedRule, SecretTableSource } from './types';

// Each host that a live grant of the imp serves; `impID` null reads every imp's.
export async function listGrantedRules(
  source: SecretTableSource,
  impID: string | null,
  trx?: Trx,
): Promise<GrantedRule[]> {
  const live = await listLiveGrants(source, impID, trx);

  return live.flatMap((entry) =>
    parseRules(entry.secret.rules).map((rule) => ({
      impID: entry.grant.impID,
      secretName: entry.secret.name,
      kind: parseKind(entry.secret.kind),
      rule,
      env: parseEnv(entry.secret.env),
      valueFile: entry.secret.value_file,
      generation: entry.secret.generation,
      githubApp: parseGithubApp(entry.secret.github_app),
      filter: parseFilter(entry.grant.filter),
      scope: parseScope(entry.grant.scope),
    })),
  );
}
