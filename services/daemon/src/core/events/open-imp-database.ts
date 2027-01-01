import type { Database } from 'bun:sqlite';
import { createImpEventLog } from '../../platform/db/create-imp-event-log';
import type { ImpEventLog } from '../../platform/db/create-imp-event-log';
import type { DB } from '../../platform/db/db';
import { openDatabase } from '../../platform/db/open-database';
import type { ImpQueries } from '../../platform/db/open-database';
import type { runMigrations } from '../../platform/db/run-migrations';

// a database with the log of what happened to its imps
export type LoggedDatabase = ImpQueries & { readonly log: ImpEventLog };

// Tests that supply a handle can hook statements on the same connection.
export type DirectImpDatabase = LoggedDatabase & { readonly sqlite: Database };

// the composition root opens each store and passes the opener down
export type OpenLoggedDatabase = (path: string, now: () => number) => Promise<LoggedDatabase>;

type Migrations = Parameters<typeof runMigrations>[1];

const LOGGED_TABLES = ['imps', 'artifacts', 'file_holds'] as const satisfies readonly (keyof DB)[];

export function openImpDatabase(
  source: Database,
  now: () => number,
  onWorkerError?: undefined,
  migrations?: Migrations,
): Promise<DirectImpDatabase>;

export function openImpDatabase(
  source: string | Database,
  now: () => number,
  onWorkerError?: (error: Error) => void,
  migrations?: Migrations,
): Promise<LoggedDatabase>;

export function openImpDatabase(
  source: string | Database,
  now: () => number,
  onWorkerError?: (error: Error) => void,
  migrations?: Migrations,
): Promise<LoggedDatabase> {
  return openDatabase(source, {
    createLog: (db) => createImpEventLog(db, now),
    loggedTables: LOGGED_TABLES,
    onWorkerError,
    migrations,
  });
}
