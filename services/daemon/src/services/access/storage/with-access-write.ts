import invariant from 'tiny-invariant';
import { isRefused } from '../../../core/tables/refused';
import type { Trx } from '../../../core/tables/types';
import type { AccessTables } from './types';

export async function withAccessWrite<T>(
  storage: AccessTables,
  write: (trx: Trx) => Promise<T>,
): Promise<T> {
  const result = await storage.transact<T>((trx) => write(trx));

  invariant(!isRefused(result), 'Access table writers throw their refusals.');

  return result;
}
