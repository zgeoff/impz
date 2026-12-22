import { expect, test } from 'bun:test';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { runMigrations, runMigrationsTo } from '../run-migrations';

function setupTest() {
  const db = createUnmigratedDatabase();

  return {
    db,
    readTables: () =>
      runSql(
        db,
        `SELECT name FROM sqlite_master
         WHERE type = 'table' AND name IN ('move_send_tickets', 'move_send_outcomes', 'move_send_reads')
         ORDER BY name`,
      ),
    writeTicket: (phase: string) =>
      runSql(
        db,
        `INSERT INTO move_send_tickets
           (id, secret_sha256, imp_id, imp_name, peer_issuer, set_name, phase, issued_at, expires_at)
         VALUES ('t1', 'aa', 'no-such-imp', 'gone', 'host:abc', 'move/t1', ?, 1, 2)`,
        [phase],
      ),
  };
}

test('it adds the three send tables to a fresh database', async () => {
  const ctx = setupTest();

  await runMigrations(ctx.db);

  const tables = await ctx.readTables();

  expect(tables).toStrictEqual([
    { name: 'move_send_outcomes' },
    { name: 'move_send_reads' },
    { name: 'move_send_tickets' },
  ]);
});

test('it adds the three send tables to a database from migration 065', async () => {
  const ctx = setupTest();

  await runMigrationsTo(ctx.db, '065_add_set_indexes_and_part_digests');
  await runMigrations(ctx.db);

  const tables = await ctx.readTables();

  expect(tables).toStrictEqual([
    { name: 'move_send_outcomes' },
    { name: 'move_send_reads' },
    { name: 'move_send_tickets' },
  ]);
});

test('it adds no send table before migration 066', async () => {
  const ctx = setupTest();

  await runMigrationsTo(ctx.db, '065_add_set_indexes_and_part_digests');

  const tables = await ctx.readTables();

  expect(tables).toStrictEqual([]);
});

test('it refuses a ticket with an unknown phase', async () => {
  const ctx = setupTest();

  await runMigrations(ctx.db);

  const inserted = ctx.writeTicket('half-open');

  await expect(inserted).rejects.toThrow();

  await Promise.allSettled([inserted]);
});

test('it refuses an outcome other than moved or aborted', async () => {
  const ctx = setupTest();

  await runMigrations(ctx.db);

  await ctx.writeTicket('open');

  const inserted = runSql(
    ctx.db,
    "INSERT INTO move_send_outcomes (ticket_id, outcome, at_ms) VALUES ('t1', 'maybe', 3)",
  );

  await expect(inserted).rejects.toThrow();

  await Promise.allSettled([inserted]);
});

test('it keeps a ticket whose imp row is gone', async () => {
  const ctx = setupTest();

  await runMigrations(ctx.db);

  await ctx.writeTicket('open');

  const rows = await runSql(ctx.db, 'SELECT id FROM move_send_tickets');

  expect(rows).toStrictEqual([{ id: 't1' }]);
});
