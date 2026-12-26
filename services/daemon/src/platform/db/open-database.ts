import { Database } from 'bun:sqlite';
import {
  createOutsideWriteTriggers,
  removeLogIDAfterOutsideWrites,
  writeNewLogID,
} from '@impz/durable';
import { buildSQLiteDialect, buildWorkerSQLiteDialect } from '@zgeoff/kysely-bun-sqlite';
import { Kysely } from 'kysely';
import { createImpEventLog } from './create-imp-event-log';
import type { ImpEventLog } from './create-imp-event-log';
import type { DB } from './db';
import { runMigrations } from './run-migrations';

export type ImpDatabase = Kysely<DB> & { readonly log: ImpEventLog };

// Tests that supply a handle can hook statements on the same connection.
export type DirectImpDatabase = ImpDatabase & { readonly sqlite: Database };

export type ImpQueries = Kysely<DB>;

// the composition root opens each store and passes the opener down
export type OpenImpDatabase = (source: string, now: () => number) => Promise<ImpDatabase>;

const LOGGED_TABLES = [
  'imps',
  'artifacts',
  'artifact_tags',
  'artifact_holders',
] as const satisfies readonly (keyof DB)[];

const PRAGMAS = [
  // impd and a script can write to the same file at the same time.
  'PRAGMA busy_timeout = 10000',
  'PRAGMA journal_mode = WAL',
  'PRAGMA foreign_keys = ON',
];

export function openDatabase(source: Database, now: () => number): Promise<DirectImpDatabase>;

export function openDatabase(
  source: string,
  now: () => number,
  onWorkerError?: (error: Error) => void,
): Promise<ImpDatabase>;

export async function openDatabase(
  source: string | Database,
  now: () => number,
  onWorkerError?: (error: Error) => void,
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

  const builder = new Kysely<DB>({ dialect });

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

    await runMigrations(db);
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
