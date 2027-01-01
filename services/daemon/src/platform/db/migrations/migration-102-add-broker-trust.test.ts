import { expect, test } from 'bun:test';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { runMigrations, runMigrationsTo } from '../run-migrations';

async function setupTest() {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '100_move_prepared_sessions');

  return { db };
}

test('it keeps each imp and drops the mark of a warm move', async () => {
  const ctx = await setupTest();

  await runSql(
    ctx.db,
    `INSERT INTO imps
       (id, name, state, slot, ip, vcpus, memory_mib, created_at, last_active_at, trust_pending)
     VALUES
       ('i-ash', 'ash', 'sleeping', 0, '10.66.0.2', 1, 512, 1, 1, 1),
       ('i-elm', 'elm', 'stopped', 1, '10.66.0.6', 1, 512, 1, 1, 0)`,
  );

  await runMigrations(ctx.db);

  const imps = await runSql(ctx.db, 'SELECT id, name, state FROM imps ORDER BY id');

  const marks = await runSql(
    ctx.db,
    "SELECT name FROM pragma_table_info('imps') WHERE name = 'trust_pending'",
  );

  expect({ imps, marks }).toStrictEqual({
    imps: [
      { id: 'i-ash', name: 'ash', state: 'sleeping' },
      { id: 'i-elm', name: 'elm', state: 'stopped' },
    ],
    marks: [],
  });
});

test('it writes no row, so each granted imp installs the certificate at its next start', async () => {
  const ctx = await setupTest();

  await runSql(
    ctx.db,
    `INSERT INTO imps
       (id, name, state, slot, ip, vcpus, memory_mib, created_at, last_active_at, trust_pending)
     VALUES ('i-ash', 'ash', 'sleeping', 0, '10.66.0.2', 1, 512, 1, 1, 1)`,
  );

  await runMigrations(ctx.db);

  const rows = await runSql(ctx.db, 'SELECT imp_id FROM broker_trust');

  expect(rows).toStrictEqual([]);
});

test('it removes the row with its imp', async () => {
  const ctx = await setupTest();

  await runMigrations(ctx.db);

  await runSql(
    ctx.db,
    `INSERT INTO imps (id, name, state, slot, ip, vcpus, memory_mib, created_at, last_active_at)
     VALUES ('i-ash', 'ash', 'stopped', 0, '10.66.0.2', 1, 512, 1, 1)`,
  );

  await runSql(ctx.db, "INSERT INTO broker_trust (imp_id, certificate) VALUES ('i-ash', 'cert-a')");
  await runSql(ctx.db, "DELETE FROM imps WHERE id = 'i-ash'");

  const rows = await runSql(ctx.db, 'SELECT imp_id FROM broker_trust');

  expect(rows).toStrictEqual([]);
});
