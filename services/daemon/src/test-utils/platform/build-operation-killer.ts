import type { KyselyPlugin, RootOperationNode } from 'kysely';
import type { LoggedDatabase } from '../../core/events/open-imp-database';
import type { ImpTransaction } from '../../platform/db/open-database';

interface StepMatch {
  readonly state?: 'queued' | 'running' | 'succeeded' | 'failed';
  readonly kind: string;
  readonly name: string;
}

type OperationKillerOptions = Readonly<{
  // the counted transaction that the process dies at, counted from 1
  stopAt: number | 'unarmed';
  moment: 'before-commit' | 'after-commit';

  // holds the process here after the counted commit, in place of its death
  pauseAfterCommit?: () => Promise<void>;
}> &
  (
    | Readonly<{
        // the one table whose writes count, in place of the tables of the durable operations
        table?: string;
        step?: never;
        everyTable?: never;
      }>
    | Readonly<{
        // the transactions that put the named step into its expected state count, in place of
        // the writes of a table
        step: StepMatch;
        table?: never;
        everyTable?: never;
      }>
    | Readonly<{
        // every transaction that writes counts, whatever its table
        everyTable: true;
        step?: never;
        table?: never;
      }>
  );

class ProcessStoppedError extends Error {
  constructor() {
    super('the process stopped');

    this.name = 'ProcessStoppedError';
  }
}

const OPERATION_TABLES = ['operations', 'operation_steps'];

// Stands in for a process that dies at a counted transaction: it rolls back, or stays committed,
// and nothing of that impd runs again. Hand `wrap` to the impd that is to die. An impd that starts
// after the death gets the plain database.
export function buildOperationKiller(options: OperationKillerOptions) {
  const state = { writes: 0, hasStopped: false, stopAt: options.stopAt };
  const named = options.table === undefined ? OPERATION_TABLES : [options.table];
  const written = options.everyTable === true ? null : named;
  const stopped = Promise.withResolvers<void>();

  const stop = (): Promise<never> => {
    state.hasStopped = true;

    stopped.resolve();

    return new Promise<never>(() => {});
  };

  const runTransaction = async <T>(
    db: LoggedDatabase,
    run: (trx: ImpTransaction) => Promise<T>,
  ): Promise<T> => {
    if (state.hasStopped) {
      return stop();
    }

    const touched = { hasWritten: false };
    const position = { count: 0 };

    try {
      const result = await db.transaction().execute(async (trx) => {
        const step = options.step;
        const matchesBefore = step === undefined ? 0 : await countMatchingSteps(trx, step);

        const value = await run(trx.withPlugin(buildSpy(touched, written)));

        const isCounted =
          step === undefined
            ? touched.hasWritten
            : (await countMatchingSteps(trx, step)) > matchesBefore;

        if (isCounted) {
          state.writes += 1;
          position.count = state.writes;
        }

        if (position.count === state.stopAt && options.moment === 'before-commit') {
          throw new ProcessStoppedError();
        }

        return value;
      });

      if (position.count === state.stopAt && options.moment === 'after-commit') {
        if (options.pauseAfterCommit !== undefined) {
          stopped.resolve();

          await options.pauseAfterCommit();

          return result;
        }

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

    // Count from this fixture's last setup write, even when setup varies between runs.
    arm: (stopAt: number) => {
      state.stopAt = state.writes + stopAt;
    },

    // how many transactions that write a counted table have committed or died so far
    countWrites: () => state.writes,
    wrap: (db: LoggedDatabase): LoggedDatabase => {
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

// count matching steps as the transaction sees them
async function countMatchingSteps(trx: ImpTransaction, step: StepMatch): Promise<number> {
  const found = await trx
    .selectFrom('operation_steps')
    .innerJoin('operations', 'operations.id', 'operation_steps.operation_id')
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where('operations.kind', '=', step.kind)
    .where('operation_steps.name', '=', step.name)
    .where('operation_steps.state', '=', step.state ?? 'succeeded')
    .executeTakeFirstOrThrow();

  return found.count;
}

interface TouchedWrites {
  hasWritten: boolean;
}

const WRITE_KINDS = new Set(['InsertQueryNode', 'UpdateQueryNode', 'DeleteQueryNode']);

// notes a write to one of the tables, or to any table when they are null
function buildSpy(touched: TouchedWrites, written: readonly string[] | null): KyselyPlugin {
  return {
    transformQuery: (args) => {
      const isCountedWrite =
        WRITE_KINDS.has(args.node.kind) &&
        (written === null ||
          collectWrittenTables(args.node).some((name) => written.includes(name)));

      touched.hasWritten ||= isCountedWrite;

      return args.node;
    },
    transformResult: (args) => Promise.resolve(args.result),
  };
}

// The names of the tables that a write statement targets: the table it inserts into, updates or
// deletes from, without its schema. A name that sits in its values or conditions, or that an alias
// gives a table, is not a target.
function collectWrittenTables(node: RootOperationNode): readonly string[] {
  return collectTargetNames(pickTarget(node));
}

function collectTargetNames(node: unknown): readonly string[] {
  if (Array.isArray(node)) {
    return node.flatMap((item: unknown) => collectTargetNames(item));
  }

  if (!isRecord(node)) {
    return [];
  }

  const record = node;

  if (record['kind'] === 'AliasNode') {
    return collectTargetNames(record['node']);
  }

  if (record['kind'] === 'SchemableIdentifierNode') {
    return collectTargetNames(record['identifier']);
  }

  if (record['kind'] === 'IdentifierNode' && typeof record['name'] === 'string') {
    return [record['name']];
  }

  return Object.values(record).flatMap((value) => collectTargetNames(value));
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null;
}

function pickTarget(node: RootOperationNode): unknown {
  if (node.kind === 'InsertQueryNode') {
    return node.into;
  }

  if (node.kind === 'UpdateQueryNode') {
    return node.table;
  }

  if (node.kind === 'DeleteQueryNode') {
    return node.from;
  }

  return undefined;
}
