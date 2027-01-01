import { expect, test } from 'bun:test';
import { createOutsideWriteTriggers } from '@impz/durable';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { runMigrations, runMigrationsTo } from '../run-migrations';

async function setupTest() {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '103_drop_artifact_views');

  return { db };
}

test('it drops each unread table and column, and keeps the rest of each imp', async () => {
  const ctx = await setupTest();

  await runSql(
    ctx.db,
    `INSERT INTO imps (id, name, state, slot, ip, vcpus, memory_mib, created_at, last_active_at,
       vm_id, image_id, egress_policy, egress_allow, memory_fork_pending, oops_boot_id, kind)
     VALUES ('i-ash', 'ash', 'running', 1, '10.66.0.2', 1, 256, 1, 1,
       'v-ash', 'img-ash', 'box', '["example.com"]', 1, 'boot-ash', 'builder')`,
  );

  await runSql(
    ctx.db,
    `INSERT INTO checkpoints (id, imp_id, label, created_at) VALUES ('cp-ash', 'i-ash', NULL, 1)`,
  );

  await runSql(ctx.db, "INSERT INTO imp_legacy_vms (imp_id, pid) VALUES ('i-ash', 42)");

  await runSql(
    ctx.db,
    "INSERT INTO move_sends (imp_id, total_bytes, created_at) VALUES ('i-ash', 1, 1)",
  );

  const before = await ctx.db.selectFrom('imps').selectAll().execute();

  await runMigrations(ctx.db);

  const after: unknown = await ctx.db.selectFrom('imps').selectAll().execute();

  const tables = await runSql(
    ctx.db,
    `SELECT name FROM sqlite_schema WHERE tbl_name IN ('checkpoints', 'move_sends',
       'move_send_reads', 'move_tickets', 'set_indexes', 'imp_legacy_vms')`,
  );

  const dropped = new Set([
    'image_id',
    'egress_policy',
    'egress_allow',
    'memory_fork_pending',
    'oops_boot_id',
    'kind',
  ]);

  const kept = before.map((imp) =>
    Object.fromEntries(Object.entries(imp).filter(([column]) => !dropped.has(column))),
  );

  expect({ after, tables }).toStrictEqual({ after: kept, tables: [] });
});

test('it keeps the text of every trigger on the imps', async () => {
  const ctx = await setupTest();

  await createOutsideWriteTriggers(ctx.db, ['imps']);

  const readTriggers = () =>
    runSql(
      ctx.db,
      "SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'imps' ORDER BY name",
    );

  const before = await readTriggers();

  await runMigrations(ctx.db);

  const after = await readTriggers();

  expect({ count: before.length, after }).toStrictEqual({ count: 5, after: before });
});
