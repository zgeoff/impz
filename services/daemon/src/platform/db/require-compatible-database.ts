import { Database, constants as sqliteConstants } from 'bun:sqlite';
import { constants, statSync } from 'node:fs';
import { copyFile, mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildSQLiteDialect } from '@zgeoff/kysely-bun-sqlite';
import { Kysely } from 'kysely';
import { readKnownMigrations } from './run-migrations';

export async function requireCompatibleDatabase(path: string): Promise<void> {
  const paths = [path, `${path}-wal`, `${path}-journal`];
  const versions = paths.map((file) => readFileVersion(file));

  if (versions[0] === null) {
    return;
  }

  const files = paths.filter((_file, index) => versions[index] !== null);

  if (files.length === 1) {
    // SQLite can create WAL sidecars even on a read-only connection. Immutable mode skips that
    // coordination, but only the main file is visible to it.
    const url = pathToFileURL(path);

    url.searchParams.set('immutable', '1');

    using sqlite = new Database(
      url.href,
      sqliteConstants.SQLITE_OPEN_READONLY | sqliteConstants.SQLITE_OPEN_URI,
    );

    await requireCompatibleConnection(sqlite);
  } else {
    // SQLite must see uncheckpointed migrations and may need to recover a hot journal.
    // Let it do that in a private directory so it never changes the original files.
    await requireCompatibleCopy(path, files);
  }

  const after = paths.map((file) => readFileVersion(file));

  if (!Bun.deepEquals(versions, after)) {
    throw new Error(`database files changed during the startup check: ${path}`);
  }
}

function readFileVersion(path: string) {
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false });

  if (stat !== undefined) {
    return {
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
    };
  }

  return null;
}

async function requireCompatibleConnection(sqlite: Database): Promise<void> {
  const db = new Kysely({ dialect: buildSQLiteDialect(sqlite) });

  try {
    await readKnownMigrations(db);
  } finally {
    await db.destroy();
  }
}

async function requireCompatibleCopy(path: string, files: readonly string[]): Promise<void> {
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'impd-migration-check-'));

  for (const file of files) {
    await copyFile(file, join(scratch.path, basename(file)), constants.COPYFILE_FICLONE);
  }

  using sqlite = new Database(join(scratch.path, basename(path)), { create: false });

  await requireCompatibleConnection(sqlite);
}
