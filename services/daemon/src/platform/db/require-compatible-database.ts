import { Database, constants as sqliteConstants } from 'bun:sqlite';
import { constants, realpathSync, statSync } from 'node:fs';
import { copyFile, mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runChecked } from '@impz/shared/commands/run-checked';
import { buildSQLiteDialect } from '@zgeoff/kysely-bun-sqlite';
import { Kysely } from 'kysely';
import * as z from 'zod';
import type { CommandRunner } from '../process/command-runner';
import { readKnownMigrationHistory, readKnownMigrations } from './run-migrations';
import type { CORE_MIGRATIONS } from './run-migrations';

interface Compatibility {
  // left out, the core's own
  readonly migrations?: typeof CORE_MIGRATIONS;

  // throws when impd can't take over what the tables hold
  readonly requireRows?: (
    tables: readonly string[],
    read: (query: string) => Promise<unknown>,
  ) => Promise<void>;
}

export async function requireCompatibleDatabase(
  path: string,
  run: CommandRunner,
  compatibility: Compatibility = {},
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

    await requireCompatibleCopy(database, files, compatibility);
  } else if (walCommand === null) {
    // SQLite can create WAL sidecars even on a read-only connection. Immutable mode skips that
    // coordination, but only the main file is visible to it.
    const url = pathToFileURL(database);

    url.searchParams.set('immutable', '1');

    using sqlite = new Database(
      url.href,
      sqliteConstants.SQLITE_OPEN_READONLY | sqliteConstants.SQLITE_OPEN_URI,
    );

    await requireCompatibleConnection(sqlite, compatibility);
  } else {
    await requireCompatibleWAL(database, walCommand, run, compatibility);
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
  compatibility: Compatibility,
): Promise<void> {
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'impd-migration-check-'));

  for (const file of files) {
    await copyFile(file, join(scratch.path, basename(file)), constants.COPYFILE_FICLONE);
  }

  using sqlite = new Database(join(scratch.path, basename(path)), { create: false });

  await requireCompatibleConnection(sqlite, compatibility);
}

const TABLES_QUERY = "SELECT name FROM sqlite_schema WHERE type = 'table'";

async function requireCompatibleConnection(
  sqlite: Database,
  compatibility: Compatibility,
): Promise<void> {
  const db = new Kysely({ dialect: buildSQLiteDialect(sqlite) });

  try {
    await readKnownMigrations(db, compatibility.migrations);

    const tables = parseTables(sqlite.query(TABLES_QUERY).all());

    await compatibility.requireRows?.(tables, (query) =>
      Promise.resolve(sqlite.query(query).all()),
    );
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
  compatibility: Compatibility,
): Promise<void> {
  const reader = { path, command, signal: AbortSignal.timeout(WAL_BUSY_TIMEOUT_MS) };

  const tableRows = await readWALRows(reader, TABLES_QUERY, run);

  const tables = parseTables(tableRows);

  await readKnownMigrationHistory((table) => {
    if (!tables.includes(table)) {
      return Promise.resolve([]);
    }

    return readWALRows(reader, `SELECT name, timestamp FROM ${table}`, run);
  }, compatibility.migrations);

  await compatibility.requireRows?.(tables, (query) => readWALRows(reader, query, run));
}

const WAL_READ_COMPLETE = 'impz-wal-read-complete';

async function readWALRows(
  reader: Readonly<{ path: string; command: readonly string[]; signal: AbortSignal }>,
  query: string,
  run: CommandRunner,
): Promise<unknown> {
  const url = pathToFileURL(reader.path);

  url.searchParams.set('mode', 'rw');

  const argv = [...reader.command, '-batch', '-bail', '-json', '-init', '/dev/null', url.href];

  // With -bail, SQLite 3.53.4 can exit successfully after the first SQL -cmd and skip the query.
  // Send one script on stdin. Exclusive mode keeps the WAL index in memory and no_ckpt_on_close
  // prevents a checkpoint on close. Ordinary read-only connections can create a -shm.
  const stdin = [
    '.output /dev/null',
    '.dbconfig no_ckpt_on_close on',
    `.timeout ${WAL_BUSY_TIMEOUT_MS}`,
    'PRAGMA locking_mode = EXCLUSIVE; PRAGMA query_only = ON;',
    '.output stdout',
    `${query};`,
    `.print ${WAL_READ_COMPLETE}\n`,
  ].join('\n');

  try {
    reader.signal.throwIfAborted();

    const stdout = await runChecked(argv, { signal: reader.signal, stdin }, run);

    // SQLite prints no JSON for zero rows. Only the final line confirms it ran the query.
    const lines = stdout.trimEnd().split('\n');

    if (lines.pop() !== WAL_READ_COMPLETE) {
      throw new Error(
        `SQLite did not finish the WAL check for ${reader.path}. Check that sqlite3 runs a complete script from stdin.`,
      );
    }

    const rows: unknown = lines.length === 0 ? [] : JSON.parse(lines.join('\n'));

    return rows;
  } catch (error) {
    if (reader.signal.aborted) {
      throw new Error(`timed out waiting for SQLite WAL access: ${reader.path}`, { cause: error });
    }

    throw error;
  }
}
