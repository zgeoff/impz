import { Database, constants as sqliteConstants } from 'bun:sqlite';
import { constants, realpathSync, statSync } from 'node:fs';
import { copyFile, mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildSQLiteDialect } from '@zgeoff/kysely-bun-sqlite';
import { Kysely } from 'kysely';
import * as z from 'zod';
import type { CommandRunner } from '../process/command-runner';
import { runChecked } from '../process/run-checked';
import { requireNoDroppedWork } from './require-no-dropped-work';
import { CORE_MIGRATIONS, readKnownMigrationHistory, readKnownMigrations } from './run-migrations';

export async function requireCompatibleDatabase(
  path: string,
  run: CommandRunner,
  migrations = CORE_MIGRATIONS,
): Promise<void> {
  if (readFileVersion(path) === null) {
    return;
  }

  const database = realpathSync(path);
  const paths = [database, `${database}-wal`, `${database}-journal`];
  const versions = paths.map((file) => readFileVersion(file));
  const [, wal, journal] = versions;
  const hasWAL = (wal?.size ?? 0n) > 0n;
  const hasJournal = (journal?.size ?? 0n) > 0n;
  const walCommand = hasWAL && !hasJournal ? await readWALCommand(run) : null;

  if (hasJournal || (hasWAL && walCommand === null)) {
    // SQLite replays a hot rollback journal before its first read. The stock Bun connection
    // also needs isolation when the host cannot run the unprivileged SQLite CLI.
    const files = paths.filter((_file, index) => versions[index] !== null);

    await requireCompatibleCopy(database, files, migrations);
  } else if (walCommand === null) {
    // SQLite can create WAL sidecars even on a read-only connection. Immutable mode skips that
    // coordination, but only the main file is visible to it.
    const url = pathToFileURL(database);

    url.searchParams.set('immutable', '1');

    using sqlite = new Database(
      url.href,
      sqliteConstants.SQLITE_OPEN_READONLY | sqliteConstants.SQLITE_OPEN_URI,
    );

    await requireCompatibleConnection(sqlite, migrations);
  } else {
    await requireCompatibleWAL(database, walCommand, run, migrations);
  }

  const after = paths.map((file) => readFileVersion(file));

  if (realpathSync(path) !== database || !Bun.deepEquals(versions, after)) {
    throw new Error(`database files changed during the startup check: ${path}`);
  }
}

function readFileVersion(path: string) {
  // A separate root SQLite reader can reapply the existing WAL owner, advancing ctime.
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false });

  if (stat !== undefined) {
    return {
      dev: stat.dev,
      ino: stat.ino,
      uid: stat.uid,
      gid: stat.gid,
      mode: stat.mode,
      size: stat.size,
      mtimeNs: stat.mtimeNs,
    };
  }

  return null;
}

async function readWALCommand(run: CommandRunner): Promise<readonly string[] | null> {
  const sqliteBin = Bun.which('sqlite3');

  if (sqliteBin === null) {
    return null;
  }

  if (process.geteuid?.() !== 0) {
    return [sqliteBin];
  }

  const setpriv = Bun.which('setpriv');

  if (setpriv === null) {
    return null;
  }

  // SQLite reapplies the WAL's ownership when its effective UID is root. The child keeps only
  // the daemon's file access capability so it can read and lock a root-owned database.
  const prefix = [
    setpriv,
    '--reuid=65534',
    '--regid=65534',
    '--clear-groups',
    '--inh-caps=-all,+dac_override',
    '--ambient-caps=-all,+dac_override',
    '--no-new-privs',
  ];

  const result = await run([...prefix, '/bin/true']);

  return result.exitCode === 0 ? [...prefix, sqliteBin] : null;
}

async function requireCompatibleCopy(
  path: string,
  files: readonly string[],
  migrations: typeof CORE_MIGRATIONS,
): Promise<void> {
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'impd-migration-check-'));

  for (const file of files) {
    await copyFile(file, join(scratch.path, basename(file)), constants.COPYFILE_FICLONE);
  }

  using sqlite = new Database(join(scratch.path, basename(path)), { create: false });

  await requireCompatibleConnection(sqlite, migrations);
}

const TABLES_QUERY = "SELECT name FROM sqlite_schema WHERE type = 'table'";

async function requireCompatibleConnection(
  sqlite: Database,
  migrations: typeof CORE_MIGRATIONS,
): Promise<void> {
  const db = new Kysely({ dialect: buildSQLiteDialect(sqlite) });

  try {
    await readKnownMigrations(db, migrations);

    const tables = parseTables(sqlite.query(TABLES_QUERY).all());

    await requireNoDroppedWork(tables, (query) => Promise.resolve(sqlite.query(query).all()));
  } finally {
    await db.destroy();
  }
}

function parseTables(rows: unknown): string[] {
  return z
    .array(z.object({ name: z.string() }))
    .parse(rows)
    .map((row) => row.name);
}

const WAL_BUSY_TIMEOUT_MS = 10_000;

async function requireCompatibleWAL(
  path: string,
  command: readonly string[],
  run: CommandRunner,
  migrations: typeof CORE_MIGRATIONS,
): Promise<void> {
  const reader = { path, command, signal: AbortSignal.timeout(WAL_BUSY_TIMEOUT_MS) };

  const tableRows = await readWALRows(reader, TABLES_QUERY, run);

  const tables = parseTables(tableRows);

  await readKnownMigrationHistory((table) => {
    if (!tables.includes(table)) {
      return Promise.resolve([]);
    }

    return readWALRows(reader, `SELECT name, timestamp FROM ${table}`, run);
  }, migrations);

  await requireNoDroppedWork(tables, (query) => readWALRows(reader, query, run));
}

async function readWALRows(
  reader: Readonly<{ path: string; command: readonly string[]; signal: AbortSignal }>,
  query: string,
  run: CommandRunner,
): Promise<unknown> {
  const url = pathToFileURL(reader.path);

  url.searchParams.set('mode', 'rw');

  // Exclusive mode keeps the WAL index in memory. The CLI can also disable checkpointing on
  // close, which Bun's SQLite API cannot do. Ordinary read-only connections can create a -shm.
  const argv = [
    ...reader.command,
    '-batch',
    '-bail',
    '-json',
    '-init',
    '/dev/null',
    '-cmd',
    '.output /dev/null',
    '-cmd',
    '.dbconfig no_ckpt_on_close on',
    '-cmd',
    `.timeout ${WAL_BUSY_TIMEOUT_MS}`,
    '-cmd',
    'PRAGMA locking_mode = EXCLUSIVE; PRAGMA query_only = ON;',
    '-cmd',
    '.output stdout',
    url.href,
    query,
  ];

  try {
    reader.signal.throwIfAborted();

    const stdout = await runChecked(argv, { signal: reader.signal }, run);

    const rows: unknown = stdout.trim() === '' ? [] : JSON.parse(stdout);

    return rows;
  } catch (error) {
    if (reader.signal.aborted) {
      throw new Error(`timed out waiting for SQLite WAL access: ${reader.path}`, { cause: error });
    }

    throw error;
  }
}
