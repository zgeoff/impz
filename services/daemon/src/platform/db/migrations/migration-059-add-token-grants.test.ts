import { expect, test } from 'bun:test';
import { listTokenRecords } from '../../../services/access/storage/list-token-records';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { runMigrations, runMigrationsTo } from '../run-migrations';

test('it keeps a token from before grants with no grants, so its scope and imps decide', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '058_add_broker_audit_imp_project');

  await runSql(
    db,
    `INSERT INTO tokens (id, name, secret_hash, scope, imps, created_at)
    VALUES ('tok0123456789abc', 'agent', ?, 'exec', '["dev-*"]', 1790000000000)`,
    ['ab'.repeat(32)],
  );

  await runMigrations(db);

  const tokens = await listTokenRecords(db);

  expect(tokens).toMatchObject([{ name: 'agent', scope: 'exec', imps: ['dev-*'], grants: null }]);
});
