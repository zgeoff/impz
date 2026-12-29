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
import { readKnownMigrationHistory, readKnownMigrations } from './run-migrations';

export async function requireCompatibleDatabase(path: string, run: CommandRunner): Promise<void> {
  if (readFileVersion(path) === null) {
    return;
  }

  const database = realpathSync(path);
  const paths = [database, `${database}-wal`, `${database}-journal`];
  const versions = paths.map((file) => readFileVersion(file));
  const [, wal, journal] = versions;
  const hasWAL = (wal?.size ?? 0n) > 0n;
  const sqliteBin = hasWAL ? Bun.which('sqlite3') : null;
  const ownershipDiffers = wal?.uid !== versions[0]?.uid || wal?.gid !== versions[0]?.gid;

  if ((journal?.size ?? 0n) > 0n || (hasWAL && (sqliteBin === null || ownershipDiffers))) {
    // SQLite replays a hot rollback journal before its first read. The stock Bun connection
    // also needs isolation for WAL recovery when the host's sqlite3 CLI is unavailable.
    const files = paths.filter((_file, index) => versions[index] !== null);

    await requireCompatibleCopy(database, files);
  } else if (sqliteBin === null) {
    // SQLite can create WAL sidecars even on a read-only connection. Immutable mode skips that
    // coordination, but only the main file is visible to it.
    const url = pathToFileURL(database);

    url.searchParams.set('immutable', '1');

    using sqlite = new Database(
      url.href,
      sqliteConstants.SQLITE_OPEN_READONLY | sqliteConstants.SQLITE_OPEN_URI,
    );

    await requireCompatibleConnection(sqlite);
  } else {
    await requireCompatibleWAL(database, sqliteBin, run);
  }

  const after = paths.map((file) => readFileVersion(file));

  if (realpathSync(path) !== database || !Bun.deepEquals(versions, after)) {
    throw new Error(`database files changed during the startup check: ${path}`);
  }
}

function readFileVersion(path: string) {
  // A root SQLite process can reapply the WAL's existing ownership on open, advancing ctime.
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

async function requireCompatibleCopy(path: string, files: readonly string[]): Promise<void> {
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'impd-migration-check-'));

  for (const file of files) {
    await copyFile(file, join(scratch.path, basename(file)), constants.COPYFILE_FICLONE);
  }

  using sqlite = new Database(join(scratch.path, basename(path)), { create: false });

  await requireCompatibleConnection(sqlite);
}

async function requireCompatibleConnection(sqlite: Database): Promise<void> {
  const db = new Kysely({ dialect: buildSQLiteDialect(sqlite) });

  try {
    await readKnownMigrations(db);
  } finally {
    await db.destroy();
  }
}

async function requireCompatibleWAL(
  path: string,
  sqliteBin: string,
  run: CommandRunner,
): Promise<void> {
  const tableRows = await readWALRows(
    path,
    sqliteBin,
    "SELECT name FROM sqlite_schema WHERE type = 'table'",
    run,
  );

  const tables = z.array(z.object({ name: z.string() })).parse(tableRows);

  await readKnownMigrationHistory((table) => {
    if (!tables.some((row) => row.name === table)) {
      return Promise.resolve([]);
    }

    return readWALRows(path, sqliteBin, `SELECT name, timestamp FROM ${table}`, run);
  });
}

async function readWALRows(
  path: string,
  sqliteBin: string,
  query: string,
  run: CommandRunner,
): Promise<unknown> {
  const url = pathToFileURL(path);

  url.searchParams.set('mode', 'rw');

  // Exclusive mode keeps the WAL index in memory. The CLI can also disable checkpointing on
  // close, which Bun's SQLite API cannot do. Ordinary read-only connections can create a -shm.
  const stdout = await runChecked(
    [
      sqliteBin,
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
      'PRAGMA locking_mode = EXCLUSIVE; PRAGMA query_only = ON;',
      '-cmd',
      '.output stdout',
      url.href,
      query,
    ],
    {},
    run,
  );

  const rows: unknown = stdout.trim() === '' ? [] : JSON.parse(stdout);

  return rows;
}
