import { Database } from 'bun:sqlite';
import {
  createOutsideWriteTriggers,
  removeLogIDAfterOutsideWrites,
  writeNewLogID,
} from '@impz/durable';
import type { ChangeSignal } from '@impz/durable';
import { buildSQLiteDialect, buildWorkerSQLiteDialect } from '@zgeoff/kysely-bun-sqlite';
import { isRecord, toSettledResult } from '@zgeoff/std';
import { Kysely, markAsAbortedTransactionErrorOrThrow } from 'kysely';
import type { Dialect, Transaction } from 'kysely';
import type { DB } from './db';
import { isSQLiteFull } from './is-sqlite-full';
import { runMigrations } from './run-migrations';

export type ImpQueries = Kysely<DB>;

export type ImpTransaction = Transaction<DB>;

// what a database needs of its event log, whatever the events say
export interface DatabaseLog {
  // impd's clock, which stamps each event a transaction appends
  readonly now: () => number;

  // a writer notifies after each commit; a reader of the table waits on it, and reads again
  readonly changes: ChangeSignal;

  // resolves once the follower holds its cursor, so it misses no write that comes after
  readonly start: () => Promise<void>;
  readonly stop: () => Promise<void>;
}

type WithLog<Log extends DatabaseLog> = ImpQueries & { readonly log: Log };

export type ImpDatabase = WithLog<DatabaseLog>;

interface OpenDatabaseOptions<Log extends DatabaseLog> {
  readonly createLog: (db: ImpQueries) => Log;

  // a write to one of them from outside impd gives the log a new ID
  readonly loggedTables: readonly (keyof DB)[];
  readonly migrations?: Parameters<typeof runMigrations>[1] | undefined;
  readonly onWorkerError?: ((error: Error) => void) | undefined;
}

const PRAGMAS = [
  // impd and a script can write to the same file at the same time.
  'PRAGMA busy_timeout = 10000',
  'PRAGMA journal_mode = WAL',
  'PRAGMA foreign_keys = ON',
];

export function openDatabase<Log extends DatabaseLog>(
  source: Database,
  options: OpenDatabaseOptions<Log>,
): Promise<WithLog<Log> & { readonly sqlite: Database }>;

export function openDatabase<Log extends DatabaseLog>(
  source: string | Database,
  options: OpenDatabaseOptions<Log>,
): Promise<WithLog<Log>>;

export async function openDatabase<Log extends DatabaseLog>(
  source: string | Database,
  options: OpenDatabaseOptions<Log>,
): Promise<WithLog<Log>> {
  const connection = source === ':memory:' ? new Database(source) : source;
  const sqlite = typeof connection === 'string' ? undefined : connection;
  const onWorkerError = options.onWorkerError;

  const dialect =
    typeof connection === 'string'
      ? buildWorkerSQLiteDialect({
          filename: connection,
          create: true,
          pragmas: PRAGMAS,
          ...(onWorkerError === undefined ? {} : { onWorkerError }),
        })
      : buildSQLiteDialect(connection);

  const builder = new Kysely<DB>({ dialect: withSQLiteCommitRollback(dialect) });

  const destroyDriver = builder.destroy.bind(builder);
  const log = options.createLog(builder);

  const db = Object.assign(builder, {
    log,
    destroy: async () => {
      try {
        await log.stop();
      } finally {
        await destroyDriver();

        sqlite?.close();
      }
    },
  });

  try {
    if (sqlite !== undefined) {
      for (const pragma of PRAGMAS) {
        sqlite.run(pragma);
      }
    }

    await runMigrations(db, options.migrations);
    await createOutsideWriteTriggers(db, options.loggedTables);
    await removeLogIDAfterOutsideWrites(db);
    await writeNewLogID(db);

    await log.start();
  } catch (error) {
    await db.destroy();

    throw error;
  }

  return sqlite === undefined ? db : Object.assign(db, { sqlite });
}

function withSQLiteCommitRollback(dialect: Dialect): Dialect {
  return {
    ...dialect,
    createDriver: () => {
      const driver = dialect.createDriver();

      return {
        ...driver,
        commitTransaction: async (connection) => {
          try {
            await driver.commitTransaction(connection);
          } catch (error) {
            if (isSQLiteFull(error)) {
              const rollback = await toSettledResult(driver.rollbackTransaction(connection));

              // SQLite may already have rolled back. Keep the commit error in either case.
              if (rollback.status === 'fulfilled' || isAbsentTransaction(rollback.reason)) {
                markAsAbortedTransactionErrorOrThrow(error);
              }
            }

            throw error;
          }
        },
      };
    },
  };
}

function isAbsentTransaction(error: unknown): boolean {
  return (
    isRecord(error) &&
    error['code'] === 'SQLITE_ERROR' &&
    error['message'] === 'cannot rollback - no transaction is active'
  );
}
