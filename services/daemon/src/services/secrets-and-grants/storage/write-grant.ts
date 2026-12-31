import type { GrantFilter, GrantScope } from '@impz/api';
import type { Trx } from '../../../core/tables/types';
import type { WritableImp } from '../../../core/write-imp/imp';
import type { RepoPin } from '../../../platform/db/types';
import { isSameGrantScope } from '../grants/is-same-grant-scope';
import { formatRepoPins } from './format-repo-pins';
import { parseScope } from './parse-secret-columns';
import type { SecretTables } from './types';

interface GrantToWrite {
  readonly secret: Readonly<{ name: string; generation: string }>;

  // null clears the filter; undefined keeps it
  readonly filter: GrantFilter | null | undefined;

  readonly scope: GrantScope | null;

  // the repo IDs a copy of a grant brings; a grant written with none starts unpinned
  readonly repoPins?: readonly RepoPin[] | null | undefined;
}

export async function writeGrant(
  storage: SecretTables,
  trx: Trx,
  imp: WritableImp,
  grant: Readonly<GrantToWrite>,
): Promise<void> {
  const secret = grant.secret;
  const filter = grant.filter;

  const [existing] = await storage.tables
    .select(trx)
    .from('grants')
    .where('impID', '=', imp.id)
    .where('secret_name', '=', secret.name)
    .list();

  // the repo IDs of a scope belong to that scope, however its names are ordered, and that secret
  const isPinsKept =
    existing !== undefined &&
    existing.secret_generation === secret.generation &&
    isSameGrantScope(parseScope(existing.scope), grant.scope);

  await storage.tables.putFor(trx, imp, 'grants', {
    secret_name: secret.name,
    secret_generation: secret.generation,
    filter: filter === undefined ? (existing?.filter ?? null) : formatJson(filter),
    scope: formatJson(grant.scope),
    repo_pins: isPinsKept ? existing.repo_pins : formatRepoPins(grant.repoPins),
  });
}

function formatJson(value: GrantFilter | GrantScope | null): string | null {
  return value === null ? null : JSON.stringify(value);
}
