import type { ImpDatabase, ImpTransaction } from '../../platform/db/open-database';
import { isRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';
import { withImpTransaction } from './with-imp-transaction';
import { withRefusalRollback } from './with-refusal-rollback';

// Runs the work in one transaction, and rolls it back when the work returns a refusal.
export function withRefusableTransaction<T>(
  db: ImpDatabase,
  work: (trx: ImpTransaction, atMs: number) => Promise<T>,
): Promise<T> {
  return withRefusalRollback<T, Refused & T>((refuse) =>
    withImpTransaction(db, async (trx, atMs) => {
      const result = await work(trx, atMs);

      return isRefused(result) ? refuse(result) : result;
    }),
  );
}
