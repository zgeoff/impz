import { expect, test } from 'bun:test';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { runMigrations, runMigrationsTo } from '../run-migrations';

test('it keeps an imp from migration 079 with no service ports', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '079_name_github_app_owners');

  await runSql(
    db,
    `INSERT INTO imps (id, name, state, vcpus, memory_mib, slot, ip, created_at, last_active_at)
     VALUES ('i1', 'web', 'sleeping', 1, 256, 1, '10.66.0.2', 1, 1)`,
  );

  await runMigrations(db);

  const rows = await runSql(db, 'SELECT id, service_ports FROM imps');

  expect(rows).toStrictEqual([{ id: 'i1', service_ports: '{}' }]);
});
