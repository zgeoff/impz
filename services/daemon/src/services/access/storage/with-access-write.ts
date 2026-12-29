import invariant from 'tiny-invariant';
import { isRefused } from '../../../core/tables/refused';
import type { Trx } from '../../../core/tables/types';
import { resolveAccessTables } from './resolve-access-tables';
import type { AccessTableSource, AccessTables } from './types';

export async function withAccessWrite<T>(
  source: AccessTableSource,
  write: (storage: AccessTables, trx: Trx) => Promise<T>,
): Promise<T> {
  const storage = await resolveAccessTables(source);
  const result = await storage.transact<T>((trx) => write(storage, trx));

  invariant(!isRefused(result), 'Access table writers throw their refusals.');

  return result;
}
