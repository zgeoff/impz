import { expect, test } from 'bun:test';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { runMigrations, runMigrationsTo } from '../run-migrations';

async function setupTest() {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '099_move_exposure_to_its_own_table');

  return { db };
}

test('it keeps each prepared session of each imp, with its time', async () => {
  const ctx = await setupTest();

  await runSql(
    ctx.db,
    `INSERT INTO imps (id, name, state, slot, ip, vcpus, memory_mib, created_at, last_active_at)
     VALUES
       ('i-ash', 'ash', 'running', 0, '10.66.0.2', 1, 512, 1, 1),
       ('i-elm', 'elm', 'sleeping', 1, '10.66.0.6', 1, 512, 1, 1)`,
  );

  await runSql(
    ctx.db,
    `INSERT INTO broker_sessions (imp_id, generation, at)
     VALUES ('i-ash', 'gen-a', 10), ('i-ash', 'gen-b', 20), ('i-elm', 'gen-a', 30)`,
  );

  await runMigrations(ctx.db);

  const rows = await runSql(
    ctx.db,
    'SELECT imp_id, generation, at_ms FROM prepared_sessions ORDER BY at_ms',
  );

  expect(rows).toStrictEqual([
    { imp_id: 'i-ash', generation: 'gen-a', at_ms: 10 },
    { imp_id: 'i-ash', generation: 'gen-b', at_ms: 20 },
    { imp_id: 'i-elm', generation: 'gen-a', at_ms: 30 },
  ]);
});

test('it leaves no table under the old name', async () => {
  const ctx = await setupTest();

  await runMigrations(ctx.db);

  const tables = await runSql(
    ctx.db,
    "SELECT name FROM sqlite_schema WHERE name IN ('broker_sessions', 'prepared_sessions')",
  );

  expect(tables).toStrictEqual([{ name: 'prepared_sessions' }]);
});

test('it still removes the sessions with their imp', async () => {
  const ctx = await setupTest();

  await runSql(
    ctx.db,
    `INSERT INTO imps (id, name, state, slot, ip, vcpus, memory_mib, created_at, last_active_at)
     VALUES
       ('i-ash', 'ash', 'running', 0, '10.66.0.2', 1, 512, 1, 1),
       ('i-elm', 'elm', 'sleeping', 1, '10.66.0.6', 1, 512, 1, 1)`,
  );

  await runSql(
    ctx.db,
    `INSERT INTO broker_sessions (imp_id, generation, at)
     VALUES ('i-ash', 'gen-a', 10), ('i-elm', 'gen-a', 30)`,
  );

  await runMigrations(ctx.db);
  await runSql(ctx.db, "DELETE FROM imps WHERE id = 'i-ash'");

  const rows = await runSql(ctx.db, 'SELECT imp_id FROM prepared_sessions');

  expect(rows).toStrictEqual([{ imp_id: 'i-elm' }]);
});

test('it still refuses a second row for one session of an imp', async () => {
  const ctx = await setupTest();

  await runSql(
    ctx.db,
    `INSERT INTO imps (id, name, state, slot, ip, vcpus, memory_mib, created_at, last_active_at)
     VALUES ('i-ash', 'ash', 'running', 0, '10.66.0.2', 1, 512, 1, 1)`,
  );

  await runSql(
    ctx.db,
    "INSERT INTO broker_sessions (imp_id, generation, at) VALUES ('i-ash', 'gen-a', 10)",
  );

  await runMigrations(ctx.db);

  await expect(
    runSql(
      ctx.db,
      "INSERT INTO prepared_sessions (imp_id, generation, at_ms) VALUES ('i-ash', 'gen-a', 40)",
    ),
  ).rejects.toThrow('UNIQUE constraint failed');
});
