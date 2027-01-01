import { toSettledResult } from '@zgeoff/std';
import { withImpTransaction } from '../core/rows/with-imp-transaction';
import { isRefused } from '../core/tables/refused';
import type { ImpDatabase, ImpTransaction } from '../platform/db/open-database';

// Runs the work in one transaction, and rolls it back when the work returns a refusal.
export async function withImageTransaction<T>(
  db: ImpDatabase,
  work: (trx: ImpTransaction, atMs: number) => Promise<T>,
): Promise<T> {
  const ended: { refusal?: T } = {};

  const rolledBack = new Error('the transaction ended in a refusal');

  const settled = await toSettledResult(
    withImpTransaction(db, async (trx, atMs) => {
      const result = await work(trx, atMs);

      if (isRefused(result)) {
        ended.refusal = result;
        throw rolledBack;
      }

      return result;
    }),
  );

  if (settled.status === 'fulfilled') {
    return settled.value;
  }

  if (settled.reason === rolledBack && ended.refusal !== undefined) {
    return ended.refusal;
  }

  throw settled.reason;
}
