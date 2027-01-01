import { expect, onTestFinished, test } from 'bun:test';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createOutsideWriteTriggers } from '@impz/durable';
import { createTempDir } from '@zgeoff/testing/fs';
import { openImpDatabase } from '../../../core/events/open-imp-database';
import { REGISTERED_MIGRATIONS } from '../../../impd/registered-migrations';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import type { ImpQueries } from '../open-database';
import { runMigrationsTo } from '../run-migrations';
import { writeConsistentCopy } from '../write-database-copy';

async function setupTest(path = join(createTempDir('imp-shared-files-').path, 'imp.sqlite')) {
  const previous = '087_add_session_storage';
  const next = '088_add_backup_and_watchdog_files';
  const db = createUnmigratedDatabase(path);

  await runMigrationsTo(db, previous, REGISTERED_MIGRATIONS);

  const migrate = () => runMigrationsTo(db, next, REGISTERED_MIGRATIONS);

  const addImp = (id: string, diskChangedAtMs: number) =>
    runSql(
      db,
      `
      INSERT INTO imps
        (id, name, state, vcpus, memory_mib, slot, ip, created_at, last_active_at, disk_changed_at_ms)
      VALUES (?, ?, 'stopped', 1, 256, 1, '10.66.0.2', 1, 1, ?)
    `,
      [id, id, diskChangedAtMs],
    );

  const addArtifact = (
    id: string,
    kind: 'image' | 'checkpoint',
    parent: string | null,
    meta: string | null = null,
  ) =>
    runSql(
      db,
      `
      INSERT INTO artifacts (id, kind, parent_id, storage_key, meta, state, parts, size_bytes,
          created_at, last_used_at)
      VALUES (?, ?, ?, ?, ?, 'ready', '["disk"]', 10, 1, 1)
      `,
      [id, kind, parent, `disk/${id}`, meta],
    );

  const readFiles = async (connection: ImpQueries = db) => ({
    artifacts: await runSql(connection, 'SELECT * FROM artifacts ORDER BY id'),
    holds: await runSql(connection, 'SELECT * FROM file_holds ORDER BY holder'),
    tags: await runSql(connection, 'SELECT * FROM artifact_tags ORDER BY scope, name'),
    holders: await runSql(connection, 'SELECT * FROM artifact_holders ORDER BY holder'),
    arrivals: await runSql(connection, 'SELECT * FROM artifact_arrivals'),
    imageMetadata: await runSql(connection, 'SELECT * FROM image_file_metadata ORDER BY files_id'),
    imps: await runSql(connection, 'SELECT * FROM imps ORDER BY id'),
    sessions: await runSql(connection, 'SELECT * FROM saved_sessions ORDER BY imp_id'),
    logFolders: await runSql(connection, 'SELECT * FROM session_log_folders ORDER BY imp_id'),
    sequences: await runSql(
      connection,
      "SELECT * FROM sqlite_sequence WHERE name <> 'backup_disk_revisions' ORDER BY name",
    ),
    outsideWrites: await runSql(connection, 'SELECT * FROM event_log_outside_writes'),
    violations: await runSql(connection, 'PRAGMA foreign_key_check'),
  });

  const readHistory = (connection: ImpQueries = db) =>
    runSql(connection, 'SELECT name FROM kysely_migration ORDER BY name');

  const readSchema = (connection: ImpQueries = db) =>
    runSql(
      connection,
      `
      SELECT type, name, sql FROM sqlite_schema
      WHERE tbl_name IN ('artifacts', 'artifact_arrivals', 'file_holds', 'artifact_tags',
        'artifact_holders', 'image_file_metadata', 'backup_disk_revisions', 'backup_last_success',
        'imps', 'saved_sessions', 'session_log_folders')
      ORDER BY type, name
    `,
    );

  const readBackupState = async (connection: ImpQueries = db) => ({
    revisions: await runSql(connection, 'SELECT * FROM backup_disk_revisions ORDER BY imp_id'),
    sequence: await runSql(
      connection,
      "SELECT seq FROM sqlite_sequence WHERE name = 'backup_disk_revisions'",
    ),
    lastSuccess: await runSql(connection, 'SELECT * FROM backup_last_success'),
  });

  return {
    db,
    path,
    previous,
    next,
    migrate,
    addImp,
    addArtifact,
    readFiles,
    readHistory,
    readSchema,
    readBackupState,
  };
}

test.each([
  { marker: 'absent', expected: [] },
  { marker: 'present', expected: [{ id: 1 }] },
])(
  'it preserves files, image metadata and session records with the outside-write marker $marker',
  async (row) => {
    const ctx = await setupTest();

    await ctx.addImp('ash', 20);
    await ctx.addArtifact('base', 'image', null, '{"labels":{"version":"1"}}');
    await ctx.addArtifact('child', 'checkpoint', 'base');

    await runSql(ctx.db, "INSERT INTO image_file_metadata VALUES ('base', 'oci/base', 'arm64')");
    await runSql(ctx.db, `INSERT INTO saved_sessions VALUES ('ash', 'run-ash', '[]')`);

    await runSql(
      ctx.db,
      "INSERT INTO session_log_folders VALUES ('ash', '0123456789abcdef0123456789abcdef', 1)",
    );

    await runSql(
      ctx.db,
      `
      INSERT INTO file_holds (artifact_id, holder, label, alias_of, ref, created_at)
      VALUES ('base', 'images', 'stable', 'previous', 'oci/base', 1),
        ('child', 'pin:owner', NULL, NULL, NULL, NULL)
    `,
    );

    await runSql(
      ctx.db,
      "INSERT INTO artifact_arrivals VALUES ('arrival', 'stage/arrival', 'disk/arrival')",
    );

    await runSql(ctx.db, 'CREATE TABLE preserved_sequence (id INTEGER PRIMARY KEY AUTOINCREMENT)');
    await runSql(ctx.db, 'INSERT INTO preserved_sequence VALUES (12)');
    await runSql(ctx.db, 'DELETE FROM preserved_sequence');

    await createOutsideWriteTriggers(ctx.db, [
      'artifacts',
      'file_holds',
      'image_file_metadata',
      'imps',
    ]);

    const outside = createUnmigratedDatabase(ctx.path);

    await runSql(outside, 'INSERT INTO event_log_outside_writes SELECT 1 WHERE ?', [
      row.expected.length,
    ]);

    const before = await ctx.readFiles();

    expect(before.outsideWrites).toStrictEqual([...row.expected]);

    await ctx.migrate();

    const after = await ctx.readFiles();

    expect(after).toStrictEqual(before);
  },
);

test('it preserves table indexes, legacy view writes and outside-write triggers', async () => {
  const ctx = await setupTest();

  await ctx.addArtifact('base', 'image', null);
  await ctx.addArtifact('child', 'checkpoint', 'base');

  await runSql(
    ctx.db,
    `
    INSERT INTO file_holds (artifact_id, holder, label)
    VALUES ('base', 'images', 'stable'), ('child', 'pin:owner', NULL)
  `,
  );

  await createOutsideWriteTriggers(ctx.db, [
    'artifacts',
    'file_holds',
    'image_file_metadata',
    'imps',
  ]);

  const readObjects = () =>
    runSql(
      ctx.db,
      `
    SELECT type, name, sql FROM sqlite_schema
    WHERE tbl_name IN ('artifacts', 'file_holds', 'artifact_tags', 'artifact_holders', 'image_file_metadata')
      AND type <> 'table' ORDER BY type, name
  `,
    );

  const before = await readObjects();

  await ctx.migrate();

  const after = await readObjects();

  const outside = createUnmigratedDatabase(ctx.path);

  await runSql(
    outside,
    `
    INSERT INTO artifact_tags (scope, name, artifact_id) VALUES ('images', 'added', 'base');
  `,
  );

  await runSql(outside, "UPDATE artifact_tags SET name = 'renamed' WHERE name = 'added'");

  const changed = await runSql(ctx.db, "SELECT label FROM file_holds WHERE label = 'renamed'");

  await runSql(outside, "DELETE FROM artifact_tags WHERE name = 'renamed'");
  await runSql(outside, "INSERT INTO artifact_holders VALUES ('child', 'pin:also')");
  await runSql(outside, "DELETE FROM artifact_holders WHERE holder = 'pin:also'");

  const final = await ctx.readFiles();

  expect(after).toStrictEqual(before);
  expect(changed).toStrictEqual([{ label: 'renamed' }]);
  expect(final.holds).toHaveLength(2);
  expect(final.outsideWrites).toHaveLength(1);
  expect(final.violations).toStrictEqual([]);
});

test('it refuses an unhandled dependent table before its cascade can remove rows', async () => {
  const ctx = await setupTest();

  await ctx.addArtifact('base', 'image', null);

  await createOutsideWriteTriggers(ctx.db, ['artifacts', 'file_holds', 'imps']);

  await runSql(
    ctx.db,
    `
    CREATE TABLE dependent (artifact_id TEXT REFERENCES artifacts(id) ON DELETE CASCADE)
  `,
  );

  await runSql(ctx.db, "INSERT INTO dependent VALUES ('base')");

  const schema = await ctx.readSchema();
  const history = await ctx.readHistory();

  await expect(ctx.migrate()).rejects.toThrow('Unexpected artifacts rebuild dependencies:');

  const retained = await runSql(ctx.db, 'SELECT * FROM dependent');

  expect(retained).toStrictEqual([{ artifact_id: 'base' }]);

  const unchanged = { schema: await ctx.readSchema(), history: await ctx.readHistory() };

  expect(unchanged).toStrictEqual({ schema, history });
});

test('it preserves a reporting view and its trigger through the artifacts rename', async () => {
  const ctx = await setupTest();

  await ctx.addArtifact('base', 'image', null);

  await runSql(
    ctx.db,
    'CREATE VIEW artifact_report AS SELECT id, last_used_at FROM main."artifacts"',
  );

  await runSql(
    ctx.db,
    `
    CREATE TRIGGER update_artifact_report INSTEAD OF UPDATE ON artifact_report
    BEGIN
      UPDATE artifacts SET last_used_at = NEW.last_used_at WHERE id = OLD.id;
    END
  `,
  );

  const readReportSchema = () =>
    runSql(
      ctx.db,
      `
    SELECT name, sql FROM sqlite_schema WHERE tbl_name = 'artifact_report' ORDER BY name
  `,
    );

  const original = await readReportSchema();

  await ctx.migrate();

  await runSql(ctx.db, "UPDATE artifact_report SET last_used_at = 9 WHERE id = 'base'");

  const report = await runSql(ctx.db, 'SELECT * FROM artifact_report');
  const reportSchema = await readReportSchema();
  const legacyRename = await runSql(ctx.db, 'PRAGMA legacy_alter_table');

  expect({ report, reportSchema, legacyRename }).toStrictEqual({
    report: [{ id: 'base', last_used_at: 9 }],
    reportSchema: original,
    legacyRename: [{ legacy_alter_table: 0 }],
  });
});

test('it preserves the backup revision sequence through replacement of an imp ID', async () => {
  const ctx = await setupTest();

  await ctx.addImp('ash', 20);
  await ctx.migrate();

  const backfilled = await ctx.readBackupState();

  await runSql(ctx.db, "UPDATE imps SET disk_changed_at_ms = 20 WHERE id = 'ash'");

  const written = await ctx.readBackupState();

  await runSql(ctx.db, "UPDATE imps SET disk_changed_at_ms = 10 WHERE id = 'ash'");
  await runSql(ctx.db, "DELETE FROM imps WHERE id = 'ash'");

  const deleted = await ctx.readBackupState();

  await ctx.addImp('ash', 20);

  const recreated = await ctx.readBackupState();

  expect({ backfilled, written, deleted, recreated }).toStrictEqual({
    backfilled: {
      revisions: [{ imp_id: 'ash', revision: 1 }],
      sequence: [{ seq: 1 }],
      lastSuccess: [],
    },
    written: {
      revisions: [{ imp_id: 'ash', revision: 2 }],
      sequence: [{ seq: 2 }],
      lastSuccess: [],
    },
    deleted: { revisions: [], sequence: [{ seq: 3 }], lastSuccess: [] },
    recreated: {
      revisions: [{ imp_id: 'ash', revision: 4 }],
      sequence: [{ seq: 4 }],
      lastSuccess: [],
    },
  });
});

test.each([
  { kind: 'watchdog', parts: '["disk","mem","vmstate"]', holder: 'watchdog:owner' },
  { kind: 'backup', parts: '["disk"]', holder: 'backup:owner' },
])('it accepts $kind files and continues to enforce artifact foreign keys', async (entry) => {
  const ctx = await setupTest();

  await ctx.migrate();

  await runSql(
    ctx.db,
    `
    INSERT INTO artifacts (id, kind, storage_key, state, parts, size_bytes, created_at, last_used_at)
    VALUES ('saved', ?, 'disk/saved', 'ready', ?, 3, 1, 1)
  `,
    [entry.kind, entry.parts],
  );

  await runSql(ctx.db, "INSERT INTO file_holds (artifact_id, holder) VALUES ('saved', ?)", [
    entry.holder,
  ]);

  await expect(runSql(ctx.db, "DELETE FROM artifacts WHERE id = 'saved'")).rejects.toThrow(
    'FOREIGN KEY constraint failed',
  );
});

test.each([
  { cut: 'marker', committed: false },
  { cut: 'commit', committed: true },
])('it reopens the correct schema after a WAL cut at $cut', async (row) => {
  const directory = createTempDir('imp-watchdog-files-');
  const path = join(directory.path, 'imp.sqlite');
  const directPath = join(directory.path, 'direct.sqlite');

  const ctx = await setupTest(path);

  await ctx.addImp('ash', 20);
  await ctx.addArtifact('base', 'image', null);
  await ctx.addArtifact('child', 'checkpoint', 'base');

  await runSql(ctx.db, "INSERT INTO image_file_metadata VALUES ('base', 'oci/base', 'x86_64')");

  await runSql(
    ctx.db,
    "INSERT INTO session_log_folders VALUES ('ash', '0123456789abcdef0123456789abcdef', 0)",
  );

  await runSql(
    ctx.db,
    `
    INSERT INTO file_holds (artifact_id, holder, label)
    VALUES ('base', 'images', 'stable'), ('child', 'pin:owner', NULL)
  `,
  );

  await runSql(
    ctx.db,
    "INSERT INTO artifact_arrivals VALUES ('arrival', 'stage/arrival', 'disk/arrival')",
  );

  await createOutsideWriteTriggers(ctx.db, ['artifacts', 'file_holds', 'imps']);

  const original = await ctx.readSchema();
  const history = await ctx.readHistory();

  await runSql(ctx.db, 'VACUUM INTO ?', [directPath]);

  const fixture = join(
    import.meta.dir,
    '../../../test-utils/platform/run-arrival-migration-cut.ts',
  );

  const child = Bun.spawnSync([process.execPath, fixture, path, row.cut, ctx.next, 'registered'], {
    timeout: 3000,
  });

  const migrations = Object.fromEntries(
    Object.entries(REGISTERED_MIGRATIONS).filter(([name]) => name <= ctx.next),
  );

  const direct = await openImpDatabase(directPath, Date.now, undefined, migrations);

  onTestFinished(() => direct.destroy());

  const interrupted = {
    history: await ctx.readHistory(),
    schema: await ctx.readSchema(),
  };

  const reopened = await openImpDatabase(path, Date.now, undefined, migrations);

  onTestFinished(() => reopened.destroy());

  expect({
    exit: child.exitCode,
    reply: child.stdout.toString().trim(),
    error: child.stderr.toString(),
    interrupted,
    files: await ctx.readFiles(reopened),
    backup: await ctx.readBackupState(reopened),
    schema: await ctx.readSchema(reopened),
  }).toStrictEqual({
    exit: 1,
    reply: `worker exited after ${row.cut}`,
    error: '',
    interrupted: {
      history: row.committed ? [...history, { name: ctx.next }] : history,
      schema: row.committed ? await ctx.readSchema(direct) : original,
    },
    files: await ctx.readFiles(direct),
    backup: await ctx.readBackupState(direct),
    schema: await ctx.readSchema(direct),
  });
});

test('it refuses an upgraded WAL with the 087 registry and accepts its restored copy', async () => {
  const directory = createTempDir('imp-watchdog-rollback-');
  const path = join(directory.path, 'imp.sqlite');
  const beforePath = join(directory.path, 'before.sqlite');

  const ctx = await setupTest(path);

  await ctx.addImp('ash', 20);
  await ctx.addArtifact('base', 'image', null);

  await runSql(
    ctx.db,
    "INSERT INTO file_holds (artifact_id, holder, label) VALUES ('base', 'images', 'stable')",
  );

  await createOutsideWriteTriggers(ctx.db, ['artifacts', 'file_holds', 'imps']);

  const original = await ctx.readFiles();

  await writeConsistentCopy(ctx.db, beforePath);
  await runSql(ctx.db, 'PRAGMA wal_checkpoint(TRUNCATE)');

  await ctx.migrate();

  const prior = Object.fromEntries(
    Object.entries(REGISTERED_MIGRATIONS).filter(([name]) => name <= ctx.previous),
  );

  const readDatabaseFiles = () =>
    [path, `${path}-wal`].map((file) => {
      const stat = statSync(file, { bigint: true });

      return {
        bytes: readFileSync(file),
        inode: stat.ino,
        mode: stat.mode,
        uid: stat.uid,
        gid: stat.gid,
        mtimeNs: stat.mtimeNs,
      };
    });

  const upgraded = readDatabaseFiles();

  await expect(runMigrationsTo(ctx.db, ctx.previous, prior)).rejects.toThrow(
    "the database is at migration 088_add_backup_and_watchdog_files, newer than this impd's last, 087_add_session_storage",
  );

  const restored = createUnmigratedDatabase(beforePath);

  await runMigrationsTo(restored, ctx.previous, prior);

  const after = await ctx.readFiles(restored);

  expect(readDatabaseFiles()).toStrictEqual(upgraded);
  expect(after).toStrictEqual(original);
});
