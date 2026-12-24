import { AsyncLocalStorage } from 'node:async_hooks';
import invariant from 'tiny-invariant';
import type { ImpDatabase } from '../../platform/db/open-database';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { TRX } from '../constants';
import { isRefused } from '../is-refused';
import type { Refused, Transact, Trx } from '../types';

interface OpenTrx {
  readonly db: ImpTransaction;
  readonly atMs: number;
}

export interface Transactions {
  readonly transact: Transact;

  // Runs work that holds an imp's turn. It throws inside another turn or a transaction.
  readonly runTurn: <T>(work: () => Promise<T>) => Promise<T>;
  readonly requireOutsideTrx: () => void;
}

class RollbackError extends Error {
  override name = 'RollbackError';

  readonly refused: Refused;

  constructor(refused: Refused) {
    super(refused.message);

    this.refused = refused;
  }
}

const openTrxs = new WeakMap<Trx, OpenTrx>();

export function getOpenTrx(trx: Trx): OpenTrx {
  const open = openTrxs.get(trx);

  invariant(open, 'the transaction has ended');

  return open;
}

export function createTransactions(db: ImpDatabase): Transactions {
  const inside = new AsyncLocalStorage<'turn' | 'transaction'>();

  // there is one connection, so a second transaction, or a read beside one, would wait for itself
  const requireOutsideTrx = () => {
    invariant(inside.getStore() !== 'transaction', 'pass the open trx on: this waits for itself');
  };

  return {
    requireOutsideTrx,
    runTurn: (work) => {
      invariant(inside.getStore() === undefined, 'this call already holds an imp or a transaction');

      return inside.run('turn', work);
    },
    transact: async (work) => {
      requireOutsideTrx();

      try {
        return await withImpTransaction(db, async (transaction, atMs) => {
          const trx: Trx = { [TRX]: true };

          openTrxs.set(trx, { db: transaction, atMs });

          try {
            const result = await inside.run('transaction', () => work(trx));

            if (isRefused(result)) {
              throw new RollbackError(result);
            }

            return result;
          } finally {
            openTrxs.delete(trx);
          }
        });
      } catch (error) {
        if (error instanceof RollbackError) {
          return error.refused;
        }

        throw error;
      }
    },
  };
}
