import { Database } from 'bun:sqlite';
import { expect, onTestFinished, test } from 'bun:test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { updateEnv } from '@zgeoff/testing';
import { REGISTERED_MIGRATIONS } from '../../impd/registered-migrations';
import { createUnmigratedDatabase } from '../../test-utils/platform/create-unmigrated-database';
import { seedFutureMigration } from '../../test-utils/platform/seed-future-migration';
import { requireCompatibleDatabase } from './require-compatible-database';
import { runMigrations, runMigrationsTo } from './run-migrations';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'impd-wal-check-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const dataDir = join(directory, 'data');

  await mkdir(dataDir);

  return {
    dataDir,
    path: join(dataDir, 'imp.sqlite'),
    source: join(directory, 'source.sqlite'),
  };
}

test('it waits for an existing reader of a compatible WAL to close', async () => {
  const ctx = await setupTest();

  const db = createUnmigratedDatabase(ctx.source);

  await runMigrationsTo(db, '083_add_imp_claim');

  db.sqlite.run('PRAGMA wal_checkpoint(TRUNCATE)');

  await runMigrations(db);
  await copyFile(ctx.source, ctx.path);
  await copyFile(`${ctx.source}-wal`, `${ctx.path}-wal`);

  await db.destroy();

  using reader = new Database(ctx.path, { readonly: true });

  reader.run('BEGIN');
  reader.query('SELECT name FROM kysely_migration').all();

  const release = setTimeout(() => {
    reader.close();
  }, 500);

  onTestFinished(() => {
    clearTimeout(release);
  });

  updateEnv('TMPDIR', '/dev/null');

  await expect(requireCompatibleDatabase(ctx.path, runCommand)).resolves.toBeUndefined();
});

test('it refuses a newer WAL without changing file bytes, ownership, mode, or change times', async () => {
  const ctx = await setupTest();

  const db = createUnmigratedDatabase(ctx.source);

  await runMigrations(db, REGISTERED_MIGRATIONS);

  db.sqlite.run('PRAGMA wal_checkpoint(TRUNCATE)');

  await seedFutureMigration(db);
  await copyFile(ctx.source, ctx.path);
  await copyFile(`${ctx.source}-wal`, `${ctx.path}-wal`);
  await copyFile(`${ctx.source}-shm`, `${ctx.path}-shm`);

  await db.destroy();

  const readFiles = () =>
    readdirSync(ctx.dataDir)
      .toSorted()
      .map((name) => {
        const path = join(ctx.dataDir, name);
        const stat = statSync(path, { bigint: true });

        return {
          name,
          bytes: readFileSync(path),
          mode: stat.mode,
          uid: stat.uid,
          gid: stat.gid,
          ctimeNs: stat.ctimeNs,
          mtimeNs: stat.mtimeNs,
        };
      });

  const before = readFiles();

  updateEnv('TMPDIR', '/dev/null');

  const last = Object.keys(REGISTERED_MIGRATIONS).toSorted().at(-1) ?? '';

  await expect(
    requireCompatibleDatabase(ctx.path, runCommand, REGISTERED_MIGRATIONS),
  ).rejects.toThrow(`999_from_a_newer_impd, newer than this impd's last, ${last}:`);

  expect(readFiles()).toStrictEqual(before);
});

test.each([
  {
    fault: 'an unreadable core timestamp',
    sql: "UPDATE kysely_migration SET timestamp = 'invalid' WHERE name = '001_create_initial_schema'",
    error: /corrupted migrations:.*001_create_initial_schema.*invalid timestamp/u,
  },
  {
    fault: 'a core timestamp that puts the first migration last',
    sql: "UPDATE kysely_migration SET timestamp = '2999-01-01T00:00:00.000Z' WHERE name = '001_create_initial_schema'",
    error: /corrupted migrations:.*001_create_initial_schema/u,
  },
  {
    fault: 'an unreadable durable timestamp',
    sql: "UPDATE kysely_migration_durable SET timestamp = 'invalid' WHERE name = 'durable_001_create_event_log'",
    error: /corrupted migrations:.*durable_001_create_event_log.*invalid timestamp/u,
  },
])('it refuses a database with $fault before startup writes', async (row) => {
  const ctx = await setupTest();

  const db = createUnmigratedDatabase(ctx.path);

  await runMigrations(db, REGISTERED_MIGRATIONS);

  const changed = db.sqlite.query(row.sql).run();

  expect(changed.changes).toBe(1);

  await expect(runMigrations(db, REGISTERED_MIGRATIONS)).rejects.toThrow(row.error);

  await db.destroy();

  const before = readFileSync(ctx.path);

  await expect(
    requireCompatibleDatabase(ctx.path, runCommand, REGISTERED_MIGRATIONS),
  ).rejects.toThrow(row.error);

  expect(readFileSync(ctx.path)).toStrictEqual(before);
});
