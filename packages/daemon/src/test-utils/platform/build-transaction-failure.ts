import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';

// Stands in for a database that fails once: the first transaction that starts after `arm` throws
// before it runs, and the ones after it go through. Hand `wrap` to the impd that is to see it.
export function buildTransactionFailure() {
  const state = { isArmed: false };

  return {
    arm: () => {
      state.isArmed = true;
    },
    wrap: (db: ImpDatabase): ImpDatabase =>
      new Proxy(db, {
        get: (target, property) => {
          if (property === 'transaction') {
            return () => ({
              execute: <T>(run: (trx: ImpTransaction) => Promise<T>) => {
                if (state.isArmed) {
                  state.isArmed = false;

                  return Promise.reject(new Error('the database failed'));
                }

                return target.transaction().execute(run);
              },
            });
          }

          const value: unknown = Reflect.get(target, property, target);
          const bound: unknown = typeof value === 'function' ? value.bind(target) : value;

          return bound;
        },
      }),
  };
}
