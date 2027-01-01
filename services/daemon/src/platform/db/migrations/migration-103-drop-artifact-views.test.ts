import { expect, test } from 'bun:test';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { runMigrations, runMigrationsTo } from '../run-migrations';

async function setupTest() {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '102_add_broker_trust');

  return { db };
}

test('it keeps each hold that the views showed, and drops the views with their triggers', async () => {
  const ctx = await setupTest();

  await runSql(
    ctx.db,
    `INSERT INTO artifacts (id, kind, storage_key, state, parts, size_bytes, created_at, last_used_at)
     VALUES ('sl-ash', 'sleep', 'sl-ash', 'ready', '["mem"]', 10, 1, 1)`,
  );

  await runSql(
    ctx.db,
    "INSERT INTO artifact_tags (scope, name, artifact_id) VALUES ('imp:i-ash', 'sleep', 'sl-ash')",
  );

  await runSql(ctx.db, "INSERT INTO artifact_holders VALUES ('sl-ash', 'imp:i-ash')");

  const readHolds = () => runSql(ctx.db, 'SELECT * FROM file_holds ORDER BY label');

  const before = await readHolds();

  await runMigrations(ctx.db);

  const views = await runSql(
    ctx.db,
    `SELECT name FROM sqlite_schema
     WHERE tbl_name IN ('artifact_tags', 'artifact_holders')`,
  );

  expect({ count: before.length, after: await readHolds(), views }).toStrictEqual({
    count: 2,
    after: before,
    views: [],
  });
});

test.each([
  { name: 'a second file under one label', hold: "('sl-elm', 'imp:i-ash', 'sleep')" },
  { name: 'a repeat of a plain hold', hold: "('sl-ash', 'imp:i-ash', NULL)" },
  { name: 'a hold on a file that is gone', hold: "('sl-gone', 'imp:i-ash', NULL)" },
])('it refuses $name once the views are gone', async (row) => {
  const ctx = await setupTest();

  await runMigrations(ctx.db);

  await runSql(
    ctx.db,
    `INSERT INTO artifacts (id, kind, storage_key, state, parts, size_bytes, created_at, last_used_at)
     VALUES ('sl-ash', 'sleep', 'sl-ash', 'ready', '["mem"]', 10, 1, 1),
       ('sl-elm', 'sleep', 'sl-elm', 'ready', '["mem"]', 10, 1, 1)`,
  );

  await runSql(
    ctx.db,
    `INSERT INTO file_holds (artifact_id, holder, label)
     VALUES ('sl-ash', 'imp:i-ash', 'sleep'), ('sl-ash', 'imp:i-ash', NULL)`,
  );

  await expect(
    runSql(ctx.db, `INSERT INTO file_holds (artifact_id, holder, label) VALUES ${row.hold}`),
  ).rejects.toThrow('constraint failed');
});
