import type { ImpID, Trx } from '../../../core/tables/types';
import type { SecretTables } from '../storage/types';
import type { DroppedGrant } from './types';

// Takes grants with no write proof, so also from a claimed imp; `secrets` null takes every one.
export async function dropGrants(
  storage: SecretTables,
  trx: Trx,
  imps: readonly ImpID[],
  secrets: readonly string[] | null,
): Promise<DroppedGrant[]> {
  const query = storage.tables.select(trx).from('grants').whereIn('impID', imps);

  const rows = await (secrets === null ? query : query.whereIn('secret_name', secrets)).list();

  for (const row of rows) {
    await storage.tables.revokeFor(trx, row.impID, 'grants', { secret_name: row.secret_name });
  }

  return rows.map((row) => ({ impID: row.impID, secret: row.secret_name }));
}
