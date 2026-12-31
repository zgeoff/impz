import type { Trx } from '../../../core/tables/types';
import { parseSecretColumns } from './parse-secret-columns';
import { resolveSecretTables } from './resolve-secret-tables';
import type { SecretRecord, SecretRow, SecretTableSource } from './types';

export async function readSecret(
  source: SecretTableSource,
  name: string,
  trx?: Trx,
): Promise<SecretRecord | undefined> {
  const row = await readSecretRow(source, name, trx);

  return row === undefined ? undefined : toSecretRecord(row);
}

// Parses no column, so a row whose rules are malformed still answers.
export async function readSecretGeneration(
  source: SecretTableSource,
  name: string,
  trx?: Trx,
): Promise<string | undefined> {
  const row = await readSecretRow(source, name, trx);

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
  source: SecretTableSource,
  name: string,
  trx?: Trx,
): Promise<SecretRow | undefined> {
  const storage = await resolveSecretTables(source);
  const rows = await storage.tables.select(trx).from('secrets').where('name', '=', name).list();

  return rows[0];
}
