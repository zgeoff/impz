import type { Database } from 'bun:sqlite';
import { openImpDatabase } from '../core/events/open-imp-database';
import type { DirectImpDatabase, LoggedDatabase } from '../core/events/open-imp-database';
import { requireCompatibleDatabase } from '../platform/db/require-compatible-database';
import { CORE_MIGRATIONS } from '../platform/db/run-migrations';
import type { CommandRunner } from '../platform/process/command-runner';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { REGISTERED_MIGRATIONS } from './registered-migrations';
import { requireNoDroppedWork } from './require-no-dropped-work';

export function openHostDatabase(
  path: Database,
  now: () => number,
  parts?: 'none',
): Promise<DirectImpDatabase>;

export function openHostDatabase(
  path: string,
  now: () => number,
  parts?: 'none',
): Promise<LoggedDatabase>;

export function openHostDatabase(
  path: Database | string,
  now: () => number,
  parts?: 'none',
): Promise<LoggedDatabase> {
  const migrations = parts === 'none' ? CORE_MIGRATIONS : REGISTERED_MIGRATIONS;

  return typeof path === 'string'
    ? openImpDatabase(path, now, reportWorkerLoss, migrations)
    : openImpDatabase(path, now, undefined, migrations);
}

interface HostDatabaseCheck {
  readonly runCommand: CommandRunner;
  readonly parts?: 'none';
}

export function requireCompatibleHostDatabase(path: string, options: HostDatabaseCheck) {
  const migrations = options.parts === 'none' ? CORE_MIGRATIONS : REGISTERED_MIGRATIONS;

  return requireCompatibleDatabase(path, options.runCommand, {
    migrations,
    requireRows: requireNoDroppedWork,
  });
}

function reportWorkerLoss(error: Error): never {
  // Let the supervisor restart impd and recover the durable operations from disk.
  try {
    getImpdLogger('storage').fatal('lost the SQLite worker: {error}', { error: error.message });
  } finally {
    process.exit(1);
  }
}
