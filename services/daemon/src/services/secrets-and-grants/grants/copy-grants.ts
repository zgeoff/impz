import type { GrantNotCopied } from '@impz/api';
import type { SecretRef } from '../../../api/types';
import { isRefused } from '../../../core/tables/refused';
import type { ImpID, Trx } from '../../../core/tables/types';
import type { WritableImp } from '../../../core/write-imp/imp';
import { listLiveGrants } from '../storage/list-live-grants';
import { parseRepoPins } from '../storage/parse-repo-pins';
import { parseFilter, parseScope } from '../storage/parse-secret-columns';
import { toSecretRecord } from '../storage/read-secret';
import type { SecretTables } from '../storage/types';
import { writeCheckedGrant } from './write-checked-grant';

interface GrantCopy {
  readonly from: ImpID;
  readonly to: WritableImp;
  readonly mayGrant: (secret: SecretRef) => boolean;
}

// Gives a fork the grants of its source that its caller may give.
export async function copyGrants(
  storage: SecretTables,
  trx: Trx,
  copy: GrantCopy,
): Promise<GrantNotCopied[]> {
  const notCopied: GrantNotCopied[] = [];

  for (const entry of await listLiveGrants(storage, copy.from, trx)) {
    const grant = entry.grant;
    const secret = entry.secret;

    if (!copy.mayGrant({ name: secret.name, generation: secret.generation })) {
      notCopied.push({ secret: secret.name, reason: 'not-grantable' });
      continue;
    }

    const written = await writeCheckedGrant(storage, trx, copy.to, {
      secret: toSecretRecord(secret),
      filter: parseFilter(grant.filter),
      scope: parseScope(grant.scope) ?? undefined,
      repoPins: parseRepoPins(grant.repo_pins),
    });

    if (isRefused(written)) {
      notCopied.push({ secret: secret.name, reason: 'clash' });
    }
  }

  return notCopied;
}
