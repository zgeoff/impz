import { expect, test } from 'bun:test';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { runMigrations, runMigrationsTo } from '../run-migrations';

test('it keeps an audit row from migration 091 with no owner and no labels', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '091_give_images_rows');

  await runSql(
    db,
    `INSERT INTO broker_audit (imp_id, imp_name, imp_project, at, status, request_bytes,
       response_bytes, duration_ms)
     VALUES ('i1', 'web', 'shop', 1, 403, 0, 0, 1)`,
  );

  await runMigrations(db);

  const rows = await runSql(
    db,
    'SELECT imp_id, imp_project, imp_owner_iss, imp_owner_sub, imp_labels FROM broker_audit',
  );

  expect(rows).toStrictEqual([
    {
      imp_id: 'i1',
      imp_project: 'shop',
      imp_owner_iss: null,
      imp_owner_sub: null,
      imp_labels: null,
    },
  ]);
});
