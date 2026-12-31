import { formatImpRef } from '@impz/api';
import type { Refused } from '../../../core/tables/refused';
import type { Trx } from '../../../core/tables/types';
import type { WritableImp } from '../../../core/write-imp/imp';
import { listGrantedRules } from '../storage/list-granted-rules';
import type { SecretRecord, SecretTables } from '../storage/types';
import { writeGrant } from '../storage/write-grant';
import { buildGrantRefusal } from './build-grant-refusal';
import { pickScopeForGrant } from './pick-scope-for-grant';
import type { WantedGrant, WrittenGrant } from './types';

interface GrantOfSecret extends WantedGrant {
  readonly secret: Readonly<SecretRecord>;
}

// Every new grant passes here: it fits its secret, and the imp has no other credential for a host
// that the secret serves, because two would leave the header ambiguous.
export async function writeCheckedGrant(
  storage: SecretTables,
  trx: Trx,
  imp: WritableImp,
  wanted: Readonly<GrantOfSecret>,
): Promise<WrittenGrant | Refused> {
  const name = formatImpRef(imp);
  const secret = wanted.secret;
  const picked = pickScopeForGrant(secret, wanted);

  if (picked.kind !== 'picked') {
    return buildGrantRefusal(name, secret.name, picked);
  }

  const granted = await listGrantedRules(storage, imp.id, trx);

  const clash = granted.find(
    (other) =>
      other.secretName !== secret.name &&
      secret.rules.some((rule) => rule.host === other.rule.host),
  );

  if (clash !== undefined) {
    return buildGrantRefusal(name, secret.name, {
      kind: 'clash',
      secretName: clash.secretName,
      host: clash.rule.host,
    });
  }

  await writeGrant(storage, trx, imp, {
    secret,
    filter: wanted.filter,
    scope: picked.scope,
    repoPins: wanted.repoPins,
  });

  return { generation: secret.generation, scope: picked.scope };
}
