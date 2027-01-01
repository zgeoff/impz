import invariant from 'tiny-invariant';
import { isRefused } from '../../../core/tables/refused';
import type { SecretTables } from './types';

export async function listFileRemovals(storage: SecretTables): Promise<string[]> {
  const rows = await storage.tables.select().from('secret_file_removals').list();

  return rows.map((row) => row.value_file);
}

export async function removeFileRemoval(storage: SecretTables, valueFile: string): Promise<void> {
  const removed = await storage.transact((trx) =>
    storage.tables.remove(trx, 'secret_file_removals', { value_file: valueFile }),
  );

  invariant(!isRefused(removed), 'The removal of a file record never refuses.');
}
