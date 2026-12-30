import { expect, test } from 'bun:test';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { runMigrationsTo } from '../run-migrations';

test('it gives a staged imp from migration 068 the one ticket that names it, and no other imp a ticket', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '068_add_set_ticket_disk_bytes');

  await runSql(
    db,
    `INSERT INTO imps (id, name, vcpus, memory_mib, slot, ip, created_at, last_active_at, state,
       move_state)
     VALUES ('i_staged', 'web', 1, 256, 1, '10.0.0.1', 1, 1, 'stopped', 'receiving'),
       ('i_live', 'db', 1, 256, 2, '10.0.0.2', 1, 1, 'stopped', NULL)`,
  );

  await runSql(
    db,
    `INSERT INTO move_tickets (id, secret_sha256, name, bytes, issued_at, stream_by, imp_id)
     VALUES ('t_staged', 'aa', 'web', 1, 1, 2, 'i_staged'),
       ('t_live', 'cc', 'db', 1, 1, 2, 'i_live')`,
  );

  await runMigrationsTo(db, '069_add_imp_move_ticket');

  const imps = await runSql(db, 'SELECT id, move_ticket_id FROM imps ORDER BY id');

  expect(imps).toStrictEqual([
    { id: 'i_live', move_ticket_id: null },
    { id: 'i_staged', move_ticket_id: 't_staged' },
  ]);
});

test('it gives a staged imp from migration 068 no ticket when two tickets name it', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '068_add_set_ticket_disk_bytes');

  await runSql(
    db,
    `INSERT INTO imps (id, name, vcpus, memory_mib, slot, ip, created_at, last_active_at, state,
       move_state)
     VALUES ('i_staged', 'web', 1, 256, 1, '10.0.0.1', 1, 1, 'stopped', 'receiving')`,
  );

  await runSql(
    db,
    `INSERT INTO move_tickets (id, secret_sha256, name, bytes, issued_at, stream_by, imp_id)
     VALUES ('t_old', 'aa', 'web', 1, 1, 2, 'i_staged'),
       ('t_new', 'bb', 'web', 1, 5, 6, 'i_staged')`,
  );

  await runMigrationsTo(db, '069_add_imp_move_ticket');

  const imps = await runSql(db, 'SELECT id, move_ticket_id FROM imps');

  expect(imps).toStrictEqual([{ id: 'i_staged', move_ticket_id: null }]);
});
