import invariant from 'tiny-invariant';
import { isRefused } from '../../../core/tables/refused';
import { resolveSecretTables } from './resolve-secret-tables';
import type { SecretTableSource } from './types';

export async function listFileRemovals(source: SecretTableSource): Promise<string[]> {
  const storage = await resolveSecretTables(source);
  const rows = await storage.tables.select().from('secret_file_removals').list();

  return rows.map((row) => row.value_file);
}

export async function removeFileRemoval(
  source: SecretTableSource,
  valueFile: string,
): Promise<void> {
  const storage = await resolveSecretTables(source);

  const removed = await storage.transact((trx) =>
    storage.tables.remove(trx, 'secret_file_removals', { value_file: valueFile }),
  );

  invariant(!isRefused(removed), 'The removal of a file record never refuses.');
}
