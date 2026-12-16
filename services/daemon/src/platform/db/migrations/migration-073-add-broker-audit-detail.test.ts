import { expect, test } from 'bun:test';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { runMigrations, runMigrationsTo } from '../run-migrations';

test('it keeps an audit row from migration 072 with no detail', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '072_add_set_ticket_warm');

  await runSql(
    db,
    `INSERT INTO broker_audit (imp_id, imp_name, at, status, request_bytes, response_bytes, duration_ms)
     VALUES ('i1', 'web', 1, 403, 0, 0, 1)`,
  );

  await runMigrations(db);

  const rows = await runSql(db, 'SELECT imp_id, detail FROM broker_audit');

  expect(rows).toStrictEqual([{ imp_id: 'i1', detail: null }]);
});
