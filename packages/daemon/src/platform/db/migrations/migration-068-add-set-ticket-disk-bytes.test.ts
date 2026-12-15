import { expect, test } from 'bun:test';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { runMigrationsTo } from '../run-migrations';

test('it keeps a ticket from migration 067 with no disk length', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '067_add_host_urls_and_set_tickets');

  await runSql(
    db,
    `INSERT INTO move_tickets (id, secret_sha256, name, bytes, issued_at, stream_by)
     VALUES ('t1', 'aa', 'web', 1, 1, 2)`,
  );

  await runMigrationsTo(db, '068_add_set_ticket_disk_bytes');

  const tickets = await runSql(db, 'SELECT id, disk_bytes FROM move_tickets');

  expect(tickets).toStrictEqual([{ id: 't1', disk_bytes: null }]);
});
