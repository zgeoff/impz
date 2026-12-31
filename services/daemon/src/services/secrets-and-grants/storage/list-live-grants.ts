import { toTagged } from '@zgeoff/std';
import type { ImpID, Trx } from '../../../core/tables/types';
import { resolveSecretTables } from './resolve-secret-tables';
import type { GrantRow, SecretRow, SecretTableSource } from './types';

export interface LiveGrant {
  readonly grant: GrantRow;
  readonly secret: SecretRow;
}

// Each grant with the secret it was made for, by the secret's name; `impID` null reads every imp's.
// It reads the grants first: a secret that is bound again before the second read has another
// generation there, so an old grant never pairs with a new binding.
export async function listLiveGrants(
  source: SecretTableSource,
  impID: string | null,
  trx?: Trx,
): Promise<LiveGrant[]> {
  const storage = await resolveSecretTables(source);

  const query = storage.tables.select(trx).from('grants').orderBy('secret_name', 'asc');

  const grants = await (
    impID === null ? query : query.where('impID', '=', toTagged<ImpID>(impID))
  ).list();

  if (grants.length === 0) {
    return [];
  }

  const names = [...new Set(grants.map((grant) => grant.secret_name))];

  const rows = await storage.tables.select(trx).from('secrets').whereIn('name', names).list();

  const secrets = new Map(rows.map((row) => [row.name, row]));

  return grants.flatMap((grant) => {
    const secret = secrets.get(grant.secret_name);

    return secret?.generation === grant.secret_generation ? [{ grant, secret }] : [];
  });
}
