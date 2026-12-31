import type { GrantScope } from '@impz/api';
import type { Trx } from '../../../core/tables/types';
import { listLiveGrants } from './list-live-grants';
import { parseRules, parseScope } from './parse-secret-columns';
import type { SecretTableSource } from './types';

export interface GrantedHost {
  readonly impID: string;
  readonly secretName: string;
  readonly generation: string;
  readonly scope: GrantScope | null;
  readonly host: string;
}

// Each host that a live grant serves; `impID` null reads every imp's. It parses no filter, so a
// filter that can't be read on one imp never stops the end of another imp's connections.
export async function listGrantedHosts(
  source: SecretTableSource,
  impID: string | null,
  trx?: Trx,
): Promise<GrantedHost[]> {
  const live = await listLiveGrants(source, impID, trx);

  return live.flatMap((entry) =>
    parseRules(entry.secret.rules).map((rule) => ({
      impID: entry.grant.impID,
      secretName: entry.secret.name,
      generation: entry.secret.generation,
      scope: parseScope(entry.grant.scope),
      host: rule.host,
    })),
  );
}
