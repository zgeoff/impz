import type { KyselyPlugin } from 'kysely';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';

interface OperationKillerOptions {
  // the transaction that writes an operation or its steps that the process dies at, counted from 1
  readonly stopAt: number;
  readonly moment: 'before-commit' | 'after-commit';
}

class ProcessStoppedError extends Error {
  constructor() {
    super('the process stopped');

    this.name = 'ProcessStoppedError';
  }
}

// Stands in for a process that dies at a transaction of the durable operations: the write rolls
// back, or stays committed, and nothing of that impd runs again. Hand `wrap` to the impd that is to
// die. An impd that starts after the death gets the plain database.
export function buildOperationKiller(options: Readonly<OperationKillerOptions>) {
  const state = { writes: 0, hasStopped: false };
  const stopped = Promise.withResolvers<void>();

  const stop = (): Promise<never> => {
    state.hasStopped = true;

    stopped.resolve();

    return new Promise<never>(() => {});
  };

  const runTransaction = async <T>(
    db: ImpDatabase,
    run: (trx: ImpTransaction) => Promise<T>,
  ): Promise<T> => {
    if (state.hasStopped) {
      return stop();
    }

    const touched = { hasWritten: false };
    const position = { count: 0 };

    try {
      const result = await db.transaction().execute(async (trx) => {
        const value = await run(trx.withPlugin(buildSpy(touched)));

        if (touched.hasWritten) {
          state.writes += 1;
          position.count = state.writes;
        }

        if (position.count === options.stopAt && options.moment === 'before-commit') {
          throw new ProcessStoppedError();
        }

        return value;
      });

      if (position.count === options.stopAt && options.moment === 'after-commit') {
        return await stop();
      }

      return result;
    } catch (error) {
      if (error instanceof ProcessStoppedError) {
        return stop();
      }

      throw error;
    }
  };

  return {
    // resolves when the process has died
    stopped: stopped.promise,

    // how many transactions that write an operation or its steps have committed or died so far
    countWrites: () => state.writes,
    wrap: (db: ImpDatabase): ImpDatabase => {
      if (state.hasStopped) {
        return db;
      }

      return new Proxy(db, {
        get: (target, property) => {
          if (property === 'transaction') {
            return () => ({
              execute: <T>(run: (trx: ImpTransaction) => Promise<T>) => runTransaction(target, run),
            });
          }

          const value: unknown = Reflect.get(target, property, target);
          const bound: unknown = typeof value === 'function' ? value.bind(target) : value;

          return bound;
        },
      });
    },
  };
}

interface TouchedWrites {
  hasWritten: boolean;
}

const WRITE_KINDS = new Set(['InsertQueryNode', 'UpdateQueryNode', 'DeleteQueryNode']);

const OPERATION_TABLE = /"(?:operations|operation_steps)"/u;

function buildSpy(touched: TouchedWrites): KyselyPlugin {
  return {
    transformQuery: (args) => {
      const isOperationWrite =
        WRITE_KINDS.has(args.node.kind) && OPERATION_TABLE.test(JSON.stringify(args.node));

      touched.hasWritten ||= isOperationWrite;

      return args.node;
    },
    transformResult: (args) => Promise.resolve(args.result),
  };
}
