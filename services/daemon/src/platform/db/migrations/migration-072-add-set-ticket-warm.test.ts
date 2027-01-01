import { expect, test } from 'bun:test';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { runMigrationsTo } from '../run-migrations';

test('it keeps a ticket from migration 071 with no warm record', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '071_add_system_drive_artifacts');

  await runSql(
    db,
    `INSERT INTO move_tickets (id, secret_sha256, name, bytes, issued_at, stream_by)
     VALUES ('t1', 'aa', 'web', 1, 1, 2)`,
  );

  await runMigrationsTo(db, '072_add_set_ticket_warm');

  const tickets = await runSql(db, 'SELECT id, warm FROM move_tickets');

  expect(tickets).toStrictEqual([{ id: 't1', warm: null }]);
});

test('it refuses a warm record that is not a JSON object', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '072_add_set_ticket_warm');

  const insert = runSql(
    db,
    `INSERT INTO move_tickets (id, secret_sha256, name, bytes, issued_at, stream_by, warm)
     VALUES ('t1', 'aa', 'web', 1, 1, 2, '[1]')`,
  );

  await expect(insert).rejects.toThrow();
});
