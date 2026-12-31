import type { GrantNotCopied } from '@impz/api';
import type { SecretRef } from '../../../api/types';
import type { ImpID, Trx } from '../../../core/tables/types';
import type { WritableImp } from '../../../core/write-imp/imp';
import { listLiveGrants } from '../storage/list-live-grants';
import { parseRepoPins } from '../storage/parse-repo-pins';
import { parseFilter, parseRules, parseScope } from '../storage/parse-secret-columns';
import type { SecretTables } from '../storage/types';
import { writeGrant } from '../storage/write-grant';
import { readClash } from './read-clash';

interface GrantCopy {
  readonly from: ImpID;
  readonly to: WritableImp;
  readonly mayGrant: (secret: SecretRef) => boolean;
}

// A live grant already fits its secret, so a fork takes it as it is, even a github-app grant from
// before scopes, which nobody could make now.
export async function copyGrants(
  storage: SecretTables,
  trx: Trx,
  copy: GrantCopy,
): Promise<GrantNotCopied[]> {
  const notCopied: GrantNotCopied[] = [];

  for (const entry of await listLiveGrants(storage, copy.from, trx)) {
    const grant = entry.grant;
    const secret = { name: entry.secret.name, generation: entry.secret.generation };

    if (!copy.mayGrant(secret)) {
      notCopied.push({ secret: secret.name, reason: 'not-grantable' });
      continue;
    }

    const clash = await readClash(storage, trx, copy.to.id, {
      name: secret.name,
      rules: parseRules(entry.secret.rules),
    });

    if (clash !== undefined) {
      notCopied.push({ secret: secret.name, reason: 'clash' });
      continue;
    }

    await writeGrant(storage, trx, copy.to, {
      secret,
      filter: parseFilter(grant.filter),
      scope: parseScope(grant.scope),
      repoPins: parseRepoPins(grant.repo_pins),
    });
  }

  return notCopied;
}
