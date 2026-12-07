import { expect, test } from 'bun:test';
import { sql } from 'kysely';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runMigrations, runMigrationsTo } from '../run-migrations';

test('it adds a github app column that an existing secret leaves empty', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '058_add_broker_audit_imp_project');

  await sql`
    INSERT INTO secrets (name, kind, rules, env, created_at, value_file)
    VALUES ('old', 'static', '[]', '[]', 1, 'old-file')
  `.execute(db);

  await runMigrations(db);

  const rows = await sql`
    SELECT github_app FROM secrets WHERE name = 'old'
  `.execute(db);

  expect(rows.rows).toStrictEqual([{ github_app: null }]);
});
