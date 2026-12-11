import { expect, test } from 'bun:test';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { runMigrationsTo } from '../run-migrations';

test('it keeps a ticket from migration 069 with no ticket it was reissued from', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '069_add_imp_move_ticket');

  await runSql(
    db,
    `INSERT INTO move_tickets (id, secret_sha256, name, bytes, issued_at, stream_by)
     VALUES ('t1', 'aa', 'web', 1, 1, 2)`,
  );

  await runMigrationsTo(db, '070_add_ticket_reissued_from');

  const tickets = await runSql(db, 'SELECT id, reissued_from FROM move_tickets');

  expect(tickets).toStrictEqual([{ id: 't1', reissued_from: null }]);
});
