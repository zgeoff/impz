import type { LoggedDatabase } from '../../core/events/open-imp-database';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';

// Stands in for a database that fails once: the first transaction that starts after `arm` throws
// before it runs, and the ones after it go through. `arm(1)` lets one transaction through first.
// `armRead` fails the first read from a table. Hand `wrap` to the impd that is to see it.
export function buildTransactionFailure() {
  const state: { isArmed: boolean; skip: number; readTable: string | null } = {
    isArmed: false,
    skip: 0,
    readTable: null,
  };

  return {
    arm: (skip = 0) => {
      state.isArmed = true;
      state.skip = skip;
    },
    armRead: (table: string) => {
      state.readTable = table;
    },
    wrap: (db: LoggedDatabase): LoggedDatabase =>
      new Proxy(db, {
        get: (target, property) => {
          if (property === 'transaction') {
            return () => ({
              execute: <T>(run: (trx: ImpTransaction) => Promise<T>) => {
                if (state.isArmed && state.skip > 0) {
                  state.skip -= 1;
                } else if (state.isArmed) {
                  state.isArmed = false;

                  return Promise.reject(new Error('the database failed'));
                }

                return target.transaction().execute(run);
              },
            });
          }

          if (property === 'selectFrom') {
            return (table: string) => {
              if (state.readTable === table) {
                state.readTable = null;
                throw new Error('the database failed');
              }

              const query: unknown = Reflect.apply(Reflect.get(target, property, target), target, [
                table,
              ]);

              return query;
            };
          }

          const value: unknown = Reflect.get(target, property, target);
          const bound: unknown = typeof value === 'function' ? value.bind(target) : value;

          return bound;
        },
      }),
  };
}
