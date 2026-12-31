import type { Trx } from '../../../core/tables/types';
import { toSecretRecord } from './read-secret';
import { resolveSecretTables } from './resolve-secret-tables';
import type { SecretRecord, SecretRow, SecretTableSource } from './types';

export async function listSecrets(source: SecretTableSource): Promise<SecretRecord[]> {
  const rows = await listSecretRows(source);

  return rows.map((row) => toSecretRecord(row));
}

export async function listSecretRows(
  source: SecretTableSource,
  trx?: Trx,
): Promise<readonly SecretRow[]> {
  const storage = await resolveSecretTables(source);

  return storage.tables.select(trx).from('secrets').orderBy('name', 'asc').list();
}
