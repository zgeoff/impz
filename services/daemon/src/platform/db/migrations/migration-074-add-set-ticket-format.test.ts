import { expect, test } from 'bun:test';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { runMigrationsTo } from '../run-migrations';

test('it reads a ticket from migration 073 as one for a disk file, with no stream bound', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '073_add_broker_audit_detail');

  await runSql(
    db,
    `INSERT INTO move_tickets (id, secret_sha256, name, bytes, issued_at, stream_by)
     VALUES ('t1', 'aa', 'web', 1, 1, 2)`,
  );

  await runMigrationsTo(db, '074_add_set_ticket_format');

  const tickets = await runSql(db, 'SELECT id, format, stream_bytes FROM move_tickets');

  expect(tickets).toStrictEqual([{ id: 't1', format: 'disk', stream_bytes: null }]);
});

test('it refuses a ticket of a format it does not know', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '074_add_set_ticket_format');

  const insert = runSql(
    db,
    `INSERT INTO move_tickets (id, secret_sha256, name, bytes, issued_at, stream_by, format)
     VALUES ('t1', 'aa', 'web', 1, 1, 2, 'tar')`,
  );

  await expect(insert).rejects.toThrow();
});
