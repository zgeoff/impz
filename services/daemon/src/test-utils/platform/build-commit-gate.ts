import { onTestFinished } from 'bun:test';
import type { KyselyPlugin, Transaction } from 'kysely';
import type { DB } from '../../platform/db/db';
import type { ImpDatabase } from '../../platform/db/open-database';

interface WriteMark {
  isTable: boolean;
}

// Holds the first transaction that updates `table`, through the database it wraps, after the
// transaction commits and before its caller hears that it did.
export function buildCommitGate(table: string) {
  const state = { isHolding: true };
  const reached = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();

  onTestFinished(() => {
    released.resolve();
  });

  const buildWriteMarker = (written: WriteMark): KyselyPlugin => ({
    transformQuery: (args) => {
      if (
        args.node.kind === 'UpdateQueryNode' &&
        JSON.stringify(args.node.table).includes(`"${table}"`)
      ) {
        written.isTable = true;
      }

      return args.node;
    },
    transformResult: (args) => Promise.resolve(args.result),
  });

  const passThrough: KyselyPlugin = {
    transformQuery: (args) => args.node,
    transformResult: (args) => Promise.resolve(args.result),
  };

  return {
    wrap: (db: ImpDatabase): ImpDatabase => {
      const gated = db.withPlugin(passThrough);
      const begin = gated.transaction.bind(gated);

      const transaction = () => {
        const builder = begin();
        const execute = builder.execute.bind(builder);

        return Object.assign(builder, {
          execute: async <T>(work: (trx: Transaction<DB>) => Promise<T>): Promise<T> => {
            const written: WriteMark = { isTable: false };

            const result = await execute((trx) => work(trx.withPlugin(buildWriteMarker(written))));

            if (state.isHolding && written.isTable) {
              state.isHolding = false;

              reached.resolve();

              await released.promise;
            }

            return result;
          },
        });
      };

      return Object.assign(gated, {
        log: db.log,
        ...('sqlite' in db ? { sqlite: db.sqlite } : {}),
        transaction,
      });
    },
    reached: reached.promise,
    release: () => {
      released.resolve();
    },
  };
}
