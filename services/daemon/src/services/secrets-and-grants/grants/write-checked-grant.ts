import { formatImpRef } from '@impz/api';
import type { Refused } from '../../../core/tables/refused';
import type { Trx } from '../../../core/tables/types';
import type { WritableImp } from '../../../core/write-imp/imp';
import type { SecretRecord, SecretTables } from '../storage/types';
import { writeGrant } from '../storage/write-grant';
import { buildGrantRefusal } from './build-grant-refusal';
import { pickScopeForGrant } from './pick-scope-for-grant';
import { readClash } from './read-clash';
import type { WantedGrant, WrittenGrant } from './types';

interface GrantOfSecret extends WantedGrant {
  readonly secret: Readonly<SecretRecord>;
}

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

  const clash = await readClash(storage, trx, imp.id, secret);

  if (clash !== undefined) {
    return buildGrantRefusal(name, secret.name, {
      kind: 'clash',
      secretName: clash.secretName,
      host: clash.host,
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
