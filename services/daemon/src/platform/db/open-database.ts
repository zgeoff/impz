import { Database } from 'bun:sqlite';
import {
  createOutsideWriteTriggers,
  removeLogIDAfterOutsideWrites,
  writeNewLogID,
} from '@impz/durable';
import { buildSQLiteDialect, buildWorkerSQLiteDialect } from '@zgeoff/kysely-bun-sqlite';
import { isRecord, toSettledResult } from '@zgeoff/std';
import { Kysely, markAsAbortedTransactionErrorOrThrow } from 'kysely';
import type { Dialect } from 'kysely';
import { createImpEventLog } from './create-imp-event-log';
import type { ImpEventLog } from './create-imp-event-log';
import type { DB } from './db';
import { isSQLiteFull } from './is-sqlite-full';
import { runMigrations } from './run-migrations';

export type ImpDatabase = Kysely<DB> & { readonly log: ImpEventLog };

// Tests that supply a handle can hook statements on the same connection.
export type DirectImpDatabase = ImpDatabase & { readonly sqlite: Database };

export type ImpQueries = Kysely<DB>;

// the composition root opens each store and passes the opener down
export type OpenImpDatabase = (source: string, now: () => number) => Promise<ImpDatabase>;

const LOGGED_TABLES = ['imps', 'artifacts', 'file_holds'] as const satisfies readonly (keyof DB)[];

const PRAGMAS = [
  // impd and a script can write to the same file at the same time.
  'PRAGMA busy_timeout = 10000',
  'PRAGMA journal_mode = WAL',
  'PRAGMA foreign_keys = ON',
];

export function openDatabase(
  source: Database,
  now: () => number,
  onWorkerError?: undefined,
  migrations?: Parameters<typeof runMigrations>[1],
): Promise<DirectImpDatabase>;

export function openDatabase(
  source: string,
  now: () => number,
  onWorkerError?: (error: Error) => void,
  migrations?: Parameters<typeof runMigrations>[1],
): Promise<ImpDatabase>;

export async function openDatabase(
  source: string | Database,
  now: () => number,
  onWorkerError?: (error: Error) => void,
  migrations?: Parameters<typeof runMigrations>[1],
): Promise<ImpDatabase> {
  const connection = source === ':memory:' ? new Database(source) : source;
  const sqlite = typeof connection === 'string' ? undefined : connection;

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
  const log = createImpEventLog(builder, now);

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

    await runMigrations(db, migrations);
    await createOutsideWriteTriggers(db, LOGGED_TABLES);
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
