import { AsyncLocalStorage } from 'node:async_hooks';
import type { KyselyPlugin } from 'kysely';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';

export interface DeathPoint {
  readonly label: string;

  // whether the process holds the database there, so another write would wait for it
  readonly isInTransaction: boolean;
}

interface DeathPointsOptions {
  // the point that the action runs at, counted from 1; past the last one, nothing happens
  readonly stopAt: number;

  // answers whether the process dies at the point
  readonly act: (point: DeathPoint) => Promise<boolean>;
}

class ProcessDiedError extends Error {
  override name = 'ProcessDiedError';
}

const WRITE_KINDS = new Set(['InsertQueryNode', 'UpdateQueryNode', 'DeleteQueryNode']);
const BUILDERS = new Set(['insertInto', 'updateTable', 'deleteFrom', 'selectFrom']);

// Counts the places where a process could die: before and after each write that it stores and each
// call that it makes of the host. At one of them it runs the action, and after a death nothing that
// went through here goes on. It counts nothing until `arm`.
export function buildDeathPoints(options: Readonly<DeathPointsOptions>) {
  const labels: string[] = [];
  const state = { isArmed: false, isDead: false };
  const died = Promise.withResolvers<void>();

  const outside = new AsyncLocalStorage<true>();

  const die = (): void => {
    state.isDead = true;

    died.resolve();
  };

  const isCounting = (): boolean => state.isArmed && outside.getStore() !== true;

  const recordPoint = (label: string): boolean => {
    labels.push(label);

    return labels.length === options.stopAt;
  };

  const probeDeath = async (point: DeathPoint): Promise<boolean> => {
    if (isCounting() && recordPoint(point.label)) {
      const isFatal = await options.act(point);

      if (isFatal) {
        die();
      }
    }

    return state.isDead;
  };

  const pass = async (label: string): Promise<void> => {
    if (state.isDead) {
      await waitForever();
    }

    const isOver = await probeDeath({ label, isInTransaction: false });

    if (isOver) {
      await waitForever();
    }
  };

  const wrapCall = async <T>(label: string, run: () => Promise<T>): Promise<T> => {
    await pass(`before ${label}`);

    const value = await run();

    await pass(`after ${label}`);

    return value;
  };

  const runTransaction = async <T>(
    db: ImpDatabase,
    run: (trx: ImpTransaction) => Promise<T>,
  ): Promise<T> => {
    if (state.isDead) {
      return waitForever();
    }

    const touched = { hasWritten: false };

    try {
      const value = await db.transaction().execute(async (trx) => {
        const ran = await run(trx.withPlugin(buildWriteSpy(touched)));

        if (touched.hasWritten) {
          const isOver = await probeDeath({ label: 'before a commit', isInTransaction: true });

          if (isOver) {
            throw new ProcessDiedError();
          }
        }

        return ran;
      });

      if (touched.hasWritten) {
        await pass('after a commit');
      }

      return value;
    } catch (error) {
      if (error instanceof ProcessDiedError) {
        return waitForever();
      }

      throw error;
    }
  };

  // a write outside a transaction commits as it runs, so only the place after it is a point: the one
  // before it is the place after whatever came before
  const statementPlugin: KyselyPlugin = {
    transformQuery: (args) => {
      if (WRITE_KINDS.has(args.node.kind)) {
        writes.add(args.queryId);
      }

      return args.node;
    },
    transformResult: async (args) => {
      if (state.isDead || writes.has(args.queryId)) {
        await pass('after a lone write');
      }

      return args.result;
    },
  };

  const writes = new WeakSet<object>();

  return {
    labels,
    died: died.promise,
    arm: (): void => {
      state.isArmed = true;
    },

    // counts nothing more, so that what checks the end of a trial can't kill the process
    disarm: (): void => {
      state.isArmed = false;
    },
    pass,
    wrapCall,

    // runs a call that a caller of the process makes, whose own writes are no points
    runOutside: <T>(run: () => Promise<T>): Promise<T> => outside.run(true, run),

    // the process that starts after the death gets the plain database
    wrapDatabase: (db: ImpDatabase): ImpDatabase => {
      if (state.isDead) {
        return db;
      }

      const spied = db.withPlugin(statementPlugin);

      return new Proxy(db, {
        get: (target, property) => {
          if (property === 'transaction') {
            return () => ({
              execute: <T>(run: (trx: ImpTransaction) => Promise<T>) => runTransaction(target, run),
            });
          }

          const owner = typeof property === 'string' && BUILDERS.has(property) ? spied : target;
          const value: unknown = Reflect.get(owner, property, owner);
          const bound: unknown = typeof value === 'function' ? value.bind(owner) : value;

          return bound;
        },
      });
    },
  };
}

export type DeathPoints = ReturnType<typeof buildDeathPoints>;

function waitForever(): Promise<never> {
  return new Promise<never>(() => {});
}

interface TouchedWrites {
  hasWritten: boolean;
}

function buildWriteSpy(touched: TouchedWrites): KyselyPlugin {
  return {
    transformQuery: (args) => {
      touched.hasWritten ||= WRITE_KINDS.has(args.node.kind);

      return args.node;
    },
    transformResult: (args) => Promise.resolve(args.result),
  };
}
