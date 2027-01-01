import { onTestFinished } from 'bun:test';
import type { KyselyPlugin, Transaction } from 'kysely';
import type { LoggedDatabase } from '../../core/events/open-imp-database';
import type { DB } from '../../platform/db/db';

interface WriteMark {
  isTable: boolean;
}

export function buildCommitGate(table: string, moment: 'before' | 'after' = 'after') {
  const state = { isHolding: true };
  const reached = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();

  onTestFinished(() => {
    released.resolve();
  });

  const hold = async (written: WriteMark) => {
    if (state.isHolding && written.isTable) {
      state.isHolding = false;

      reached.resolve();

      await released.promise;
    }
  };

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
    wrap: (db: LoggedDatabase): LoggedDatabase => {
      const gated = db.withPlugin(passThrough);
      const begin = gated.transaction.bind(gated);

      const transaction = () => {
        const builder = begin();
        const execute = builder.execute.bind(builder);

        return Object.assign(builder, {
          execute: async <T>(work: (trx: Transaction<DB>) => Promise<T>): Promise<T> => {
            const written: WriteMark = { isTable: false };

            const result = await execute(async (trx) => {
              const value = await work(trx.withPlugin(buildWriteMarker(written)));

              if (moment === 'before') {
                await hold(written);
              }

              return value;
            });

            if (moment === 'after') {
              await hold(written);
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
