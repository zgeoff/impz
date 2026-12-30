import { expect, onTestFinished, test } from 'bun:test';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { createTempDir } from '@zgeoff/testing/fs';
import invariant from 'tiny-invariant';
import type { ImpQueries } from '../platform/db/open-database';
import { runMigrationsTo } from '../platform/db/run-migrations';
import { writeConsistentCopy } from '../platform/db/write-database-copy';
import { createUnmigratedDatabase } from '../test-utils/platform/create-unmigrated-database';
import { runSql } from '../test-utils/platform/run-sql';
import { openHostDatabase, requireCompatibleHostDatabase } from './open-host-database';
import { REGISTERED_MIGRATIONS } from './registered-migrations';

async function setupTest() {
  const directory = createTempDir('imp-guest-services-migration-');
  const path = join(directory.path, 'imp.sqlite');
  const directPath = join(directory.path, 'direct.sqlite');
  const db = createUnmigratedDatabase(path);
  const migration = '089_add_guest_services';
  const previous = '088_add_backup_and_watchdog_files';

  const predecessors = Object.fromEntries(
    Object.entries(REGISTERED_MIGRATIONS).filter(([name]) => name < migration),
  );

  invariant(Object.keys(predecessors).toSorted().at(-1) === previous);

  await runMigrationsTo(db, '085_add_artifact_arrivals');

  await runSql(
    db,
    `INSERT INTO artifacts (id, kind, storage_key, state, parts, size_bytes, digest, source_digest,
       meta, created_at, last_used_at)
     VALUES
       ('named', 'image', 'named-key', 'ready', '["disk"]', 10, 'sha256:disk', 'sha256:source',
        '{"ref":"fixture/base:v1","arch":"arm64","receivedDigest":"sha256:received"}', 1, 2),
       ('unnamed', 'image', 'unnamed-key', 'ready', '["disk"]', 20, NULL, NULL,
        '{"ref":"fixture/replaced:v1","arch":"x86_64"}', 3, 4)`,
  );

  await runSql(
    db,
    "INSERT INTO artifact_tags (scope, name, artifact_id, ref) VALUES ('images', 'base', 'named', 'fixture/current:v2')",
  );

  await runMigrationsTo(db, previous, predecessors);

  await runSql(
    db,
    `
    INSERT INTO imps (id, name, state, vcpus, memory_mib, slot, ip, created_at, last_active_at,
      service_ports, image_artifact_id)
    VALUES ('i1', 'web', 'sleeping', 1, 256, 1, '10.66.0.2', 1, 1, '{"api":8080}', 'named')
  `,
  );

  await runSql(db, "INSERT INTO file_holds (artifact_id, holder) VALUES ('unnamed', 'imp:i1')");

  await runSql(
    db,
    `
    INSERT INTO saved_sessions VALUES ('i1', 'session-run', '[]');
  `,
  );

  await runSql(
    db,
    "INSERT INTO session_log_folders VALUES ('i1', '0123456789abcdef0123456789abcdef', 1)",
  );

  await runSql(db, "UPDATE imps SET disk_changed_at_ms=31 WHERE id='i1'");
  await runSql(db, "INSERT INTO backup_last_success VALUES (1, 'fixture-backup', 37)");

  const readHistory = (connection: ImpQueries = db) =>
    runSql(connection, 'SELECT name FROM kysely_migration ORDER BY name');

  const readSchema = (connection: ImpQueries = db) =>
    runSql(
      connection,
      "SELECT name, sql FROM sqlite_schema WHERE name IN ('saved_services', 'unsettled_addresses') ORDER BY name",
    );

  const readPredecessor = async (connection: ImpQueries = db) => ({
    imps: await runSql(
      connection,
      'SELECT id, state, service_ports, image_artifact_id, disk_changed_at_ms FROM imps ORDER BY id',
    ),
    artifacts: await runSql(connection, 'SELECT * FROM artifacts ORDER BY id'),
    tags: await runSql(connection, 'SELECT * FROM artifact_tags ORDER BY scope, name'),
    holds: await runSql(connection, 'SELECT * FROM file_holds ORDER BY artifact_id, holder, label'),
    images: await runSql(connection, 'SELECT * FROM image_file_metadata ORDER BY files_id'),
    sessions: await runSql(connection, 'SELECT * FROM saved_sessions ORDER BY imp_id'),
    folders: await runSql(connection, 'SELECT * FROM session_log_folders ORDER BY imp_id'),
    diskRevisions: await runSql(connection, 'SELECT * FROM backup_disk_revisions ORDER BY imp_id'),
    backupSuccess: await runSql(connection, 'SELECT * FROM backup_last_success ORDER BY id'),
  });

  const readState = async (connection: ImpQueries = db) => ({
    predecessor: await readPredecessor(connection),
    history: await readHistory(connection),
    schema: await readSchema(connection),
    violations: await runSql(connection, 'PRAGMA foreign_key_check'),
  });

  return {
    db,
    path,
    directPath,
    migration,
    previous,
    predecessors,
    readState,
  };
}

test.each([
  { cut: 'marker', count: 0 },
  { cut: 'commit', count: 2 },
])('it matches an uninterrupted upgrade after the worker exits on the $cut reply', async (row) => {
  const ctx = await setupTest();
  const before = await ctx.readState();
  const journal = await runSql(ctx.db, 'PRAGMA journal_mode');

  const fixture = join(import.meta.dir, '../test-utils/platform/run-arrival-migration-cut.ts');

  await runSql(ctx.db, 'VACUUM INTO ?', [ctx.directPath]);

  const child = Bun.spawnSync(
    [process.execPath, fixture, ctx.path, row.cut, ctx.migration, 'registered'],
    { timeout: 3000 },
  );

  const interrupted = await ctx.readState();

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
    tables: row.count,
    history: row.count === 0 ? before.history : [...before.history, { name: ctx.migration }],
    journal: [{ journal_mode: 'wal' }],
    predecessor: before.predecessor,
    violations: [],
  });

  expect(before.predecessor.images).toStrictEqual([
    { files_id: 'named', ref: 'fixture/base:v1', arch: 'arm64' },
    { files_id: 'unnamed', ref: 'fixture/replaced:v1', arch: 'x86_64' },
  ]);

  const direct = await openHostDatabase(ctx.directPath, Date.now);

  onTestFinished(() => direct.destroy());

  const reopened = await openHostDatabase(ctx.path, Date.now);

  onTestFinished(() => reopened.destroy());

  const expected = await ctx.readState(direct);

  expect(expected.history.slice(-6)).toStrictEqual([
    { name: '085_add_artifact_arrivals' },
    { name: '086_add_image_file_metadata' },
    { name: '087_add_session_storage' },
    { name: '088_add_backup_and_watchdog_files' },
    { name: '089_add_guest_services' },
    { name: '090_convert_move_and_builder_claims' },
  ]);

  const retried = await ctx.readState(reopened);

  expect(retried).toStrictEqual({ ...expected, predecessor: before.predecessor, violations: [] });
});

test('it refuses the 089 WAL with the 088 registry and opens the verified predecessor copy', async () => {
  const ctx = await setupTest();
  const before = await ctx.readState();

  await writeConsistentCopy(ctx.db, ctx.directPath);
  await runSql(ctx.db, 'PRAGMA wal_checkpoint(TRUNCATE)');
  await runMigrationsTo(ctx.db, ctx.migration, REGISTERED_MIGRATIONS);

  const readDatabaseFiles = () =>
    [ctx.path, `${ctx.path}-wal`].map((file) => {
      const stat = statSync(file, { bigint: true });

      return { bytes: readFileSync(file), inode: stat.ino, mtimeNs: stat.mtimeNs };
    });

  const upgraded = readDatabaseFiles();

  await expect(runMigrationsTo(ctx.db, ctx.previous, ctx.predecessors)).rejects.toThrow(
    `the database is at migration ${ctx.migration}, newer than this impd's last, ${ctx.previous}`,
  );

  const restored = createUnmigratedDatabase(ctx.directPath);

  await runMigrationsTo(restored, ctx.previous, ctx.predecessors);

  expect({
    current: readDatabaseFiles(),
    restored: await ctx.readState(restored),
  }).toStrictEqual({ current: upgraded, restored: before });
});

test('it keeps recorded feature rows on reopen and refuses the same database with the part omitted', async () => {
  const ctx = await setupTest();

  await runMigrationsTo(ctx.db, ctx.migration, REGISTERED_MIGRATIONS);
  await runSql(ctx.db, "INSERT INTO saved_services VALUES ('i1', '1/boot', '[]')");

  await runSql(
    ctx.db,
    "INSERT INTO unsettled_addresses (imp_id, service, attempt, kind) VALUES ('i1', 'web', 'attempt', 'remove')",
  );

  const before = await ctx.readState();

  await runSql(ctx.db, 'VACUUM INTO ?', [ctx.directPath]);
  await requireCompatibleHostDatabase(ctx.directPath, { runCommand });

  const full = await openHostDatabase(ctx.directPath, Date.now);

  onTestFinished(() => full.destroy());

  await expect(openHostDatabase(ctx.directPath, Date.now, 'none')).rejects.toThrow(
    `the database is at migration ${ctx.migration}, newer than this impd's last, 090_convert_move_and_builder_claims`,
  );

  expect({
    state: await ctx.readState(full),
    saved: await runSql(full, 'SELECT imp_id, run, services FROM saved_services'),
    pending: await runSql(full, 'SELECT imp_id, service, attempt FROM unsettled_addresses'),
  }).toStrictEqual({
    state: {
      ...before,
      history: [...before.history, { name: '090_convert_move_and_builder_claims' }],
    },
    saved: [{ imp_id: 'i1', run: '1/boot', services: '[]' }],
    pending: [{ imp_id: 'i1', service: 'web', attempt: 'attempt' }],
  });
});

test('it gives each imp one snapshot and cascades both kinds of row when the imp goes', async () => {
  const ctx = await setupTest();

  await runMigrationsTo(ctx.db, ctx.migration, REGISTERED_MIGRATIONS);
  await runSql(ctx.db, "INSERT INTO saved_services VALUES ('i1', '1/boot', '[]')");

  await runSql(
    ctx.db,
    "INSERT INTO unsettled_addresses (imp_id, service, attempt, kind) VALUES ('i1', 'api', 'first', 'add'), ('i1', 'web', 'second', 'remove')",
  );

  await runSql(ctx.db, "DELETE FROM imps WHERE id = 'i1'");

  expect({
    recorded: await runSql(ctx.db, 'SELECT * FROM saved_services'),
    unsettled: await runSql(ctx.db, 'SELECT * FROM unsettled_addresses'),
  }).toStrictEqual({ recorded: [], unsettled: [] });
});

test('it refuses a core-only history in the full database preflight and opener', async () => {
  const directory = createTempDir('imp-registered-history-');
  const corePath = join(directory.path, 'core.sqlite');
  const fullPath = join(directory.path, 'full.sqlite');

  const core = await openHostDatabase(corePath, Date.now, 'none');
  const full = await openHostDatabase(fullPath, Date.now);

  const coreHistory = await runSql(
    core,
    "SELECT name FROM kysely_migration WHERE name >= '087' ORDER BY name",
  );

  const fullHistory = await runSql(
    full,
    "SELECT name FROM kysely_migration WHERE name >= '087' ORDER BY name",
  );

  await core.destroy();
  await full.destroy();

  expect(coreHistory).toStrictEqual([
    { name: '088_add_backup_and_watchdog_files' },
    { name: '090_convert_move_and_builder_claims' },
  ]);

  expect(fullHistory).toStrictEqual([
    { name: '087_add_session_storage' },
    { name: '088_add_backup_and_watchdog_files' },
    { name: '089_add_guest_services' },
    { name: '090_convert_move_and_builder_claims' },
  ]);

  await expect(
    requireCompatibleHostDatabase(corePath, { runCommand, parts: 'none' }),
  ).resolves.toBeUndefined();

  await expect(requireCompatibleHostDatabase(fullPath, { runCommand })).resolves.toBeUndefined();

  const before = readFileSync(corePath);

  await expect(openHostDatabase(corePath, Date.now)).rejects.toThrow('087_add_session_storage');

  await expect(requireCompatibleHostDatabase(corePath, { runCommand })).rejects.toThrow(
    '087_add_session_storage',
  );

  expect(readFileSync(corePath)).toStrictEqual(before);
});
