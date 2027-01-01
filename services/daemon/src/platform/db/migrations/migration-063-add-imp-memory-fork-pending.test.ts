import { expect, test } from 'bun:test';
import { sql } from 'kysely';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runMigrationsTo } from '../run-migrations';

test('it adds a memory fork flag that an existing imp leaves off', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '062_add_secret_github_app');

  await sql`
    INSERT INTO imps (id, name, vcpus, memory_mib, slot, ip, created_at, last_active_at, state)
    VALUES ('i_old', 'old', 1, 256, 1, '10.0.0.1', 1, 1, 'sleeping')
  `.execute(db);

  await runMigrationsTo(db, '063_add_imp_memory_fork_pending');

  const rows = await sql`
    SELECT memory_fork_pending FROM imps WHERE name = 'old'
  `.execute(db);

  expect(rows.rows).toStrictEqual([{ memory_fork_pending: 0 }]);
});
