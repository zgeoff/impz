import { expect, onTestFinished, test } from 'bun:test';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { createTempDir } from '@zgeoff/testing/fs';
import * as z from 'zod';
import { openHostDatabase, requireCompatibleHostDatabase } from '../../../impd/open-host-database';
import { REGISTERED_MIGRATIONS } from '../../../impd/registered-migrations';
import type { ImpQueries } from '../../../platform/db/open-database';
import { requireCompatibleDatabase } from '../../../platform/db/require-compatible-database';
import { runMigrationsTo } from '../../../platform/db/run-migrations';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { MIGRATION_087_ADD_SESSION_STORAGE } from './migration-087-add-session-storage';

async function setupTest() {
  const directory = createTempDir('imp-session-storage-migration-');
  const path = join(directory.path, 'imp.sqlite');
  const directPath = join(directory.path, 'direct.sqlite');
  const db = createUnmigratedDatabase(path);

  await runMigrationsTo(db, '085_add_artifact_arrivals');

  await runSql(
    db,
    `INSERT INTO artifacts (id, kind, storage_key, state, parts, size_bytes,
       meta, created_at, last_used_at)
     VALUES ('image', 'image', 'storage-key', 'ready', '["disk"]', 10,
        '{"ref":"fixture/base:v1","arch":"arm64"}', 1, 2)`,
  );

  await runMigrationsTo(db, '086_add_image_file_metadata');

  await runSql(
    db,
    `INSERT INTO imps (id, name, state, vcpus, memory_mib, slot, ip, created_at, last_active_at,
      service_ports, image_artifact_id)
    VALUES ('old', 'old', 'sleeping', 1, 512, 2, 'old', 1, 1, '{"api":8080}', 'image')`,
  );

  await runSql(db, "INSERT INTO file_holds (artifact_id, holder) VALUES ('image', 'imp:old')");

  const readUpgrade = async (connection: ImpQueries = db) => ({
    predecessor: {
      imps: await runSql(connection, 'SELECT * FROM imps ORDER BY id'),
      artifacts: await runSql(connection, 'SELECT * FROM artifacts ORDER BY id'),
      holds: await runSql(
        connection,
        'SELECT * FROM file_holds ORDER BY artifact_id, holder, label',
      ),
      images: await runSql(connection, 'SELECT * FROM image_file_metadata ORDER BY files_id'),
    },
    history: await runSql(connection, 'SELECT name FROM kysely_migration ORDER BY name'),
    schema: await runSql(
      connection,
      `SELECT name, sql FROM sqlite_schema
      WHERE name IN ('saved_sessions', 'session_log_folders') ORDER BY name`,
    ),
    violations: await runSql(connection, 'PRAGMA foreign_key_check'),
  });

  return { db, path, directPath, readUpgrade };
}

test('it enrolls existing imps for local log import when the migration commits', async () => {
  const ctx = await setupTest();

  const existingSchema = `SELECT type, name, sql FROM sqlite_schema
    WHERE tbl_name NOT IN ('saved_sessions', 'session_log_folders') ORDER BY type, name`;

  const schemaBefore = await runSql(ctx.db, existingSchema);
  const before = await ctx.readUpgrade();

  await runMigrationsTo(ctx.db, '087_add_session_storage', REGISTERED_MIGRATIONS);

  const folders = await ctx.db.selectFrom('session_log_folders').selectAll().execute();
  const snapshots = await ctx.db.selectFrom('saved_sessions').selectAll().execute();
  const schemaAfter = await runSql(ctx.db, existingSchema);
  const after = await ctx.readUpgrade();

  expect({
    folders,
    snapshots,
    schema: schemaAfter,
    predecessor: after.predecessor,
    violations: after.violations,
  }).toStrictEqual({
    folders: [{ imp_id: 'old', folder: expect.stringMatching(/^[0-9a-f]{32}$/u), legacy: 1 }],
    snapshots: [],
    schema: schemaBefore,
    predecessor: before.predecessor,
    violations: [],
  });
});

test('it can retry interrupted session storage creation after rollback', async () => {
  const ctx = await setupTest();

  const interrupted = ctx.db.transaction().execute(async (trx) => {
    await MIGRATION_087_ADD_SESSION_STORAGE.up(trx);

    throw new Error('interrupted before commit');
  });

  await expect(interrupted).rejects.toThrow('interrupted before commit');

  await runMigrationsTo(ctx.db, '087_add_session_storage', REGISTERED_MIGRATIONS);

  const folders = await ctx.db.selectFrom('session_log_folders').selectAll().execute();

  expect(folders).toStrictEqual([
    { imp_id: 'old', folder: expect.stringMatching(/^[0-9a-f]{32}$/u), legacy: 1 },
  ]);
});

test('it never enrolls a staged warm receive for legacy snapshot import', async () => {
  const ctx = await setupTest();

  await runSql(ctx.db, "UPDATE imps SET move_state = 'receiving' WHERE id = 'old'");
  await runMigrationsTo(ctx.db, '087_add_session_storage', REGISTERED_MIGRATIONS);
  await runSql(ctx.db, "UPDATE imps SET move_state = NULL WHERE id = 'old'");

  const folders = await ctx.db.selectFrom('session_log_folders').selectAll().execute();

  expect(folders).toStrictEqual([]);
});

test.each([
  { cut: 'marker', tables: 0 },
  { cut: 'commit', tables: 2 },
])('it preserves the 086 rows after a WAL interruption at the 087 $cut reply', async (row) => {
  const ctx = await setupTest();

  const migration = '087_add_session_storage';

  const before = await ctx.readUpgrade();
  const journal = await runSql(ctx.db, 'PRAGMA journal_mode');

  const fixture = join(
    import.meta.dir,
    '../../../test-utils/platform/run-arrival-migration-cut.ts',
  );

  await runSql(ctx.db, 'VACUUM INTO ?', [ctx.directPath]);

  const child = Bun.spawnSync(
    [process.execPath, fixture, ctx.path, row.cut, migration, 'registered'],
    { timeout: 3000 },
  );

  const interrupted = await ctx.readUpgrade();

  expect({
    exit: child.exitCode,
    output: child.stdout.toString().trim(),
    stderr: child.stderr.toString(),
    tables: interrupted.schema.length,
    history: interrupted.history,
    journal,
    predecessor: interrupted.predecessor,
    violations: interrupted.violations,
  }).toStrictEqual({
    exit: 1,
    output: `worker exited after ${row.cut}`,
    stderr: '',
    tables: row.tables,
    history: row.tables === 0 ? before.history : [...before.history, { name: migration }],
    journal: [{ journal_mode: 'wal' }],
    predecessor: before.predecessor,
    violations: [],
  });

  expect(before.history.at(-1)).toStrictEqual({ name: '086_add_image_file_metadata' });

  expect(before.predecessor.images).toStrictEqual([
    { files_id: 'image', ref: 'fixture/base:v1', arch: 'arm64' },
  ]);

  const recorded =
    row.tables === 0 ? [] : await ctx.db.selectFrom('session_log_folders').selectAll().execute();

  const direct = await openHostDatabase(ctx.directPath, Date.now);

  onTestFinished(() => direct.destroy());

  const reopened = await openHostDatabase(ctx.path, Date.now);

  onTestFinished(() => reopened.destroy());

  const expected = await ctx.readUpgrade(direct);
  const recovered = await ctx.readUpgrade(reopened);
  const folders = await reopened.selectFrom('session_log_folders').selectAll().execute();

  const expectedFolders =
    row.tables === 0
      ? [{ imp_id: 'old', folder: expect.stringMatching(/^[0-9a-f]{32}$/u), legacy: 1 }]
      : recorded;

  const goneColumns = new Set([
    'egress_allow',
    'egress_policy',
    'exposure',
    'image_id',
    'kind',
    'memory_fork_pending',
    'oops_boot_id',
    'public_auth',
    'public_hash',
    'public_user',
    'trust_pending',
  ]);

  const oldImps = z.array(z.record(z.string(), z.unknown())).parse(before.predecessor.imps);

  const keptImps = oldImps.map((imp) =>
    Object.fromEntries(Object.entries(imp).filter(([column]) => !goneColumns.has(column))),
  );

  expect(recovered).toStrictEqual({
    ...expected,
    predecessor: {
      ...before.predecessor,
      imps: keptImps,
      images: [
        {
          files_id: 'image',
          ref: 'fixture/base:v1',
          arch: 'arm64',
          digest: 'storage-key',
          received_digest: null,
          source_imp_id: null,
          last_used_at: 2,
        },
      ],
    },
    violations: [],
  });

  expect(folders).toStrictEqual(expectedFolders);
});

test('it refuses the 087 database from the 086 predecessor before changing state', async () => {
  const ctx = await setupTest();

  await runMigrationsTo(ctx.db, '087_add_session_storage', REGISTERED_MIGRATIONS);
  await runSql(ctx.db, 'VACUUM INTO ?', [ctx.directPath]);

  const before = await Bun.file(ctx.directPath).bytes();

  const predecessor = Object.fromEntries(
    Object.entries(REGISTERED_MIGRATIONS).filter(([name]) => name < '087_add_session_storage'),
  );

  await requireCompatibleHostDatabase(ctx.directPath, { runCommand });

  await expect(
    requireCompatibleDatabase(ctx.directPath, runCommand, { migrations: predecessor }),
  ).rejects.toThrow(
    "the database is at migration 087_add_session_storage, newer than this impd's last, 086_add_image_file_metadata",
  );

  const after = await Bun.file(ctx.directPath).bytes();

  expect(after).toStrictEqual(before);
});
