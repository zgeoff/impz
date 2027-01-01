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
import { seedImp } from '../../test-utils/platform/seed-imp';
import { seedOperation } from '../../test-utils/platform/seed-operation';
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

test('it refuses a WAL when SQLite exits successfully before reading the tables', async () => {
  const ctx = await setupTest();

  const db = createUnmigratedDatabase(ctx.source);

  await runMigrations(db);
  await copyFile(ctx.source, ctx.path);
  await copyFile(`${ctx.source}-wal`, `${ctx.path}-wal`);

  await db.destroy();

  const checking = requireCompatibleDatabase(ctx.path, (argv, options) =>
    runCommand(argv, { ...options, stdin: '.quit\n' }),
  );

  await expect(checking).rejects.toThrow('SQLite did not finish the WAL check');
});

test('it accepts a WAL when SQLite finishes reading a database with no tables', async () => {
  const ctx = await setupTest();

  const db = createUnmigratedDatabase(ctx.source);

  db.sqlite.run('PRAGMA user_version = 1');

  await copyFile(ctx.source, ctx.path);
  await copyFile(`${ctx.source}-wal`, `${ctx.path}-wal`);

  await db.destroy();

  await expect(requireCompatibleDatabase(ctx.path, runCommand)).resolves.toBeUndefined();
});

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

test.each([
  { journal: 'a WAL', kind: 'imp.create' },
  { journal: 'no WAL', kind: 'imp.create' },
  { journal: 'a WAL', kind: 'vm.fork-memory' },
] as const)(
  'it refuses a released database with $journal and an open $kind, names its imp and leaves the files as they were',
  async (row) => {
    const ctx = await setupTest();

    const db = createUnmigratedDatabase(ctx.source);

    await runMigrations(db);

    const imp = await seedImp({ db }, { name: 'web' });

    const id = await seedOperation(db, {
      kind: row.kind,
      params: {},
      targetId: imp.id,
      state: 'queued',
      nowMs: 1000,
    });

    if (row.journal === 'no WAL') {
      db.sqlite.run('PRAGMA wal_checkpoint(TRUNCATE)');
    } else {
      await copyFile(`${ctx.source}-wal`, `${ctx.path}-wal`);
    }

    await copyFile(ctx.source, ctx.path);

    await db.destroy();

    const readFiles = () =>
      readdirSync(ctx.dataDir)
        .toSorted()
        .map((name) => ({ name, bytes: readFileSync(join(ctx.dataDir, name)) }));

    const before = readFiles();

    await expect(
      requireCompatibleDatabase(ctx.path, runCommand, REGISTERED_MIGRATIONS),
    ).rejects.toThrow(
      `cannot upgrade this host while it has work that this impd can't finish. Run the release it ran before, settle each of these, then upgrade: imp web (${imp.id}) has the open ${row.kind} ${id}: let it finish, or remove the imp when it is parked`,
    );

    expect(readFiles()).toStrictEqual(before);
  },
);

test('it takes a released database whose creates have ended', async () => {
  const ctx = await setupTest();

  const db = createUnmigratedDatabase(ctx.path);

  await runMigrations(db);

  await seedOperation(db, {
    kind: 'imp.create',
    params: {},
    targetId: null,
    state: 'ended',
    nowMs: 1000,
  });

  await db.destroy();

  await expect(
    requireCompatibleDatabase(ctx.path, runCommand, REGISTERED_MIGRATIONS),
  ).resolves.toBeUndefined();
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
