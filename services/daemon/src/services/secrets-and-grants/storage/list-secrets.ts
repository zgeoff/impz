import type { Trx } from '../../../core/tables/types';
import { toSecretRecord } from './read-secret';
import type { SecretRecord, SecretRow, SecretTables } from './types';

export async function listSecrets(storage: SecretTables): Promise<SecretRecord[]> {
  const rows = await listSecretRows(storage);

  return rows.map((row) => toSecretRecord(row));
}

export function listSecretRows(storage: SecretTables, trx?: Trx): Promise<readonly SecretRow[]> {
  return storage.tables.select(trx).from('secrets').orderBy('name', 'asc').list();
}
