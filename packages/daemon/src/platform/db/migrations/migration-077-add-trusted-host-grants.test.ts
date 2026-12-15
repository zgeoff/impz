import { expect, test } from 'bun:test';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { runMigrations, runMigrationsTo } from '../run-migrations';

test('it leaves each host trusted before it without its grants kept', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '076_add_set_move_checkpoints');

  await runSql(
    db,
    `INSERT INTO trusted_issuers (issuer, kind, name, keys, created_at)
     VALUES ('host:aa', 'host', 'cobalt', '[]', 1)`,
  );

  await runMigrations(db);

  const rows = await runSql(db, 'SELECT name, is_grants_kept FROM trusted_issuers');

  expect(rows).toStrictEqual([{ name: 'cobalt', is_grants_kept: 0 }]);
});
