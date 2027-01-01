import type { Trx } from '../../../core/tables/types';
import { parseSecretColumns } from './parse-secret-columns';
import type { SecretRecord, SecretRow, SecretTables } from './types';

export async function readSecret(
  storage: SecretTables,
  name: string,
  trx?: Trx,
): Promise<SecretRecord | undefined> {
  const row = await readSecretRow(storage, name, trx);

  return row === undefined ? undefined : toSecretRecord(row);
}

// Parses no column, so a row whose rules are malformed still answers.
export async function readSecretGeneration(
  storage: SecretTables,
  name: string,
  trx?: Trx,
): Promise<string | undefined> {
  const row = await readSecretRow(storage, name, trx);

  return row?.generation;
}

export function toSecretRecord(row: Readonly<SecretRow>): SecretRecord {
  return {
    name: row.name,
    ...parseSecretColumns(row),
    generation: row.generation,
    valueFile: row.value_file,
    createdAt: new Date(row.created_at),
  };
}

async function readSecretRow(
  storage: SecretTables,
  name: string,
  trx?: Trx,
): Promise<SecretRow | undefined> {
  const rows = await storage.tables.select(trx).from('secrets').where('name', '=', name).list();

  return rows[0];
}
