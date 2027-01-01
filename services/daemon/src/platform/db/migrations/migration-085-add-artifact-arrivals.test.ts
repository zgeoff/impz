import { expect, onTestFinished, test } from 'bun:test';
import { join } from 'node:path';
import { createOutsideWriteTriggers } from '@impz/durable';
import { createTempDir } from '@zgeoff/testing/fs';
import { openImpDatabase } from '../../../core/events/open-imp-database';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import type { ImpQueries } from '../open-database';
import { MIGRATIONS, runMigrationsTo } from '../run-migrations';

async function setupTest(path?: string) {
  const previous = '084_label_file_holds';
  const arrival = '085_add_artifact_arrivals';
  const db = createUnmigratedDatabase(path);

  await runMigrationsTo(db, previous);

  await runSql(
    db,
    `INSERT INTO artifacts (id, kind, parent_id, storage_key, digest, state, parts, size_bytes,
        created_at, last_used_at)
     VALUES ('base', 'image', NULL, 'disk/base', 'sha256:base', 'ready', '["disk"]', 10, 1, 1),
       ('child', 'checkpoint', 'base', 'disk/child', NULL, 'ready', '["disk"]', 20, 2, 2),
       ('retiring', 'checkpoint', NULL, 'disk/retiring', NULL, 'removing', '["disk"]', 30, 3, 3)`,
  );

  await runSql(
    db,
    `INSERT INTO file_holds (artifact_id, holder, label, alias_of, ref, created_at)
     VALUES ('base', 'images', 'stable', 'previous', 'oci/base', 1),
       ('child', 'pin:owner', NULL, NULL, NULL, NULL)`,
  );

  await createOutsideWriteTriggers(db, ['artifacts', 'file_holds']);

  const readFiles = async (connection: ImpQueries = db) => ({
    artifacts: await runSql(connection, 'SELECT * FROM artifacts ORDER BY id'),
    holds: await runSql(connection, 'SELECT * FROM file_holds ORDER BY holder'),
    tags: await runSql(connection, 'SELECT * FROM artifact_tags ORDER BY scope, name'),
    holders: await runSql(connection, 'SELECT * FROM artifact_holders ORDER BY holder'),
    outsideWrites: await runSql(connection, 'SELECT * FROM event_log_outside_writes'),
  });

  const readHistory = (connection: ImpQueries = db) =>
    runSql(connection, 'SELECT * FROM kysely_migration ORDER BY name');

  const readState = async (connection: ImpQueries = db) => ({
    files: await readFiles(connection),
    history: await readHistory(connection),
    schema: await runSql(
      connection,
      'SELECT type, name, sql FROM sqlite_schema ORDER BY type, name',
    ),
  });

  const upgrade = () => runMigrationsTo(db, arrival);

  return { db, previous, arrival, readFiles, readHistory, readState, upgrade };
}

test.each([false, true])(
  'it upgrades readable artifacts and preserves outside-write markers (%s)',
  async (marked) => {
    const ctx = await setupTest();

    await runSql(ctx.db, 'INSERT INTO event_log_outside_writes SELECT 1 WHERE ?', [Number(marked)]);

    const files = await ctx.readFiles();
    const history = await ctx.readHistory();

    await ctx.upgrade();

    expect({
      files: await ctx.readFiles(),
      history: await ctx.readHistory(),
      arrivals: await runSql(ctx.db, 'SELECT * FROM artifact_arrivals'),
      violations: await runSql(ctx.db, 'PRAGMA foreign_key_check'),
    }).toStrictEqual({
      files,
      history: [...history, { name: ctx.arrival, timestamp: expect.any(String) }],
      arrivals: [],
      violations: [],
    });
  },
);

test.each([
  { cut: 'marker', migrations: 0 },
  { cut: 'commit', migrations: 1 },
])('it matches an uninterrupted upgrade after the worker exits on the $cut reply', async (row) => {
  const directory = createTempDir('imp-artifact-arrivals-');
  const path = join(directory.path, 'imp.sqlite');
  const directPath = join(directory.path, 'direct.sqlite');

  const fixture = join(
    import.meta.dir,
    '../../../test-utils/platform/run-arrival-migration-cut.ts',
  );

  const ctx = await setupTest(path);

  await runSql(ctx.db, 'VACUUM INTO ?', [directPath]);

  const before = await ctx.readHistory();

  const result = Bun.spawnSync([process.execPath, fixture, path, row.cut, ctx.arrival], {
    timeout: 3000,
  });

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString().trim(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({
    exitCode: 1,
    stdout: `worker exited after ${row.cut}`,
    stderr: '',
  });

  const interrupted = await ctx.readHistory();

  const table = await runSql(
    ctx.db,
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'artifact_arrivals'",
  );

  const committedHistory = [...before, { name: ctx.arrival, timestamp: expect.any(String) }];

  expect({
    schemaChanges: table.length,
    history: interrupted,
  }).toStrictEqual({
    schemaChanges: row.migrations,
    history: row.migrations === 0 ? before : committedHistory,
  });

  const migrations = Object.fromEntries(
    Object.entries(MIGRATIONS).filter(([name]) => name <= ctx.arrival),
  );

  const direct = await openImpDatabase(directPath, Date.now, undefined, migrations);

  onTestFinished(() => direct.destroy());

  const reopened = await openImpDatabase(path, Date.now, undefined, migrations);

  onTestFinished(() => reopened.destroy());

  const expected = await ctx.readState(direct);
  const retried = await ctx.readState(reopened);

  expect(retried).toStrictEqual({
    ...expected,
    history: row.migrations === 0 ? committedHistory : interrupted,
  });
});

test('it records both storage keys for a file that is still arriving', async () => {
  const ctx = await setupTest();

  await ctx.upgrade();

  await runSql(
    ctx.db,
    "INSERT INTO artifact_arrivals (id, stage_key, storage_key) VALUES ('new', 'stage/new', 'disk/new')",
  );

  expect({
    arrivals: await runSql(ctx.db, 'SELECT * FROM artifact_arrivals'),
    artifacts: await runSql(ctx.db, "SELECT id FROM artifacts WHERE id = 'new'"),
  }).toStrictEqual({
    arrivals: [{ id: 'new', stage_key: 'stage/new', storage_key: 'disk/new' }],
    artifacts: [],
  });
});

test.each([
  { id: 'first', stage: 'stage/second', final: 'disk/second', error: 'artifact_arrivals.id' },
  {
    id: 'second',
    stage: 'stage/first',
    final: 'disk/second',
    error: 'artifact_arrivals.stage_key',
  },
  {
    id: 'second',
    stage: 'stage/second',
    final: 'disk/first',
    error: 'artifact_arrivals.storage_key',
  },
  { id: 'second', stage: 'disk/second', final: 'disk/second', error: 'CHECK constraint failed' },
])('it rejects conflicting arrival keys with $error', async (row) => {
  const ctx = await setupTest();

  await ctx.upgrade();

  const insert = 'INSERT INTO artifact_arrivals (id, stage_key, storage_key) VALUES (?, ?, ?)';

  await runSql(ctx.db, insert, ['first', 'stage/first', 'disk/first']);

  await expect(runSql(ctx.db, insert, [row.id, row.stage, row.final])).rejects.toThrow(row.error);
});

test('it rejects migration 085 before writing when the registry ends at 084', async () => {
  const ctx = await setupTest();

  await ctx.upgrade();

  const before = await ctx.readState();

  const older = Object.fromEntries(
    Object.entries(MIGRATIONS).filter(([name]) => name <= ctx.previous),
  );

  await expect(runMigrationsTo(ctx.db, ctx.previous, older)).rejects.toThrow(
    "the database is at migration 085_add_artifact_arrivals, newer than this impd's last, 084_label_file_holds",
  );

  const unchanged = await ctx.readState();

  expect(unchanged).toStrictEqual(before);
});
