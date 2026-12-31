import { expect, test } from 'bun:test';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { runMigrations, runMigrationsTo } from '../run-migrations';

async function setupTest() {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '094_add_broker_audit_owner_labels');

  await runSql(
    db,
    `INSERT INTO imps (id, name, state, slot, ip, vcpus, memory_mib, created_at, last_active_at,
       egress_policy, egress_allow)
     VALUES
       ('i-box', 'box', 'running', 0, '10.66.0.2', 1, 512, 1, 1, 'box', '["github.com"]'),
       ('i-none', 'none', 'stopped', 1, '10.66.0.6', 1, 512, 1, 1, 'none', '[]'),
       ('i-odd', 'odd', 'stopped', 2, '10.66.0.10', 1, 512, 1, 1, 'granted-only', 'not json')`,
  );

  return { db };
}

test('it carries each policy over as it is stored, one that impd cannot read too', async () => {
  const ctx = await setupTest();

  await runMigrations(ctx.db);

  const rows = await runSql(ctx.db, 'SELECT * FROM egress_policies ORDER BY imp_id');

  expect(rows).toStrictEqual([
    { imp_id: 'i-box', mode: 'box', allow: '["github.com"]' },
    { imp_id: 'i-none', mode: 'none', allow: '[]' },
    { imp_id: 'i-odd', mode: 'granted-only', allow: 'not json' },
  ]);
});

test('it keeps each network and its members', async () => {
  const ctx = await setupTest();

  await runSql(ctx.db, "INSERT INTO networks (id, name, created_at) VALUES ('net-1', 'lab', 5)");

  await runSql(
    ctx.db,
    "INSERT INTO network_members (network_id, imp_id) VALUES ('net-1', 'i-box')",
  );

  await runMigrations(ctx.db);

  const networks = await runSql(ctx.db, 'SELECT id, name, created_at FROM networks');
  const members = await runSql(ctx.db, 'SELECT network_id, imp_id FROM network_members');

  expect(networks).toStrictEqual([{ id: 'net-1', name: 'lab', created_at: 5 }]);
  expect(members).toStrictEqual([{ network_id: 'net-1', imp_id: 'i-box' }]);
});

test('it removes the policy with its imp', async () => {
  const ctx = await setupTest();

  await runMigrations(ctx.db);
  await runSql(ctx.db, "DELETE FROM imps WHERE id = 'i-box'");

  const rows = await runSql(ctx.db, 'SELECT imp_id FROM egress_policies ORDER BY imp_id');

  expect(rows).toStrictEqual([{ imp_id: 'i-none' }, { imp_id: 'i-odd' }]);
});
