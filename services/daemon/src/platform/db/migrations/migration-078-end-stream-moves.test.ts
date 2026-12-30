import { expect, test } from 'bun:test';
import { captureImpdLogs } from '../../../test-utils/platform/capture-impd-logs';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { runMigrationsTo } from '../run-migrations';

test('it ends a stream send from migration 077, and the imp stays here as it was', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '077_add_trusted_host_grants');

  await runSql(
    db,
    `INSERT INTO imps (id, name, vcpus, memory_mib, slot, ip, created_at, last_active_at, state,
       move_state)
     VALUES ('i_sent', 'web', 1, 256, 1, '10.0.0.1', 1, 1, 'stopped', 'sending')`,
  );

  await runSql(
    db,
    `INSERT INTO move_sends (imp_id, total_bytes, created_at, step, halted)
     VALUES ('i_sent', 1, 1, 'streaming', 1)`,
  );

  await runMigrationsTo(db, '078_end_stream_moves');

  const imps = await runSql(db, 'SELECT id, state, move_state, move_ticket_id FROM imps');
  const sends = await runSql(db, 'SELECT imp_id FROM move_sends');

  expect({ imps, sends }).toStrictEqual({
    imps: [{ id: 'i_sent', state: 'stopped', move_state: null, move_ticket_id: null }],
    sends: [],
  });
});

test('it keeps the move mark on an imp whose commit went out from migration 077, so neither copy starts unasked', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '077_add_trusted_host_grants');

  await runSql(
    db,
    `INSERT INTO imps (id, name, vcpus, memory_mib, slot, ip, created_at, last_active_at, state,
       move_state)
     VALUES ('i_sent', 'web', 1, 256, 1, '10.0.0.1', 1, 1, 'stopped', 'sending'),
       ('i_moved', 'db', 1, 256, 2, '10.0.0.2', 1, 1, 'stopped', 'moved')`,
  );

  await runSql(
    db,
    `INSERT INTO move_sends (imp_id, total_bytes, created_at, step, halted)
     VALUES ('i_sent', 1, 1, 'sent', 0), ('i_moved', 1, 1, 'sent', 0)`,
  );

  await runMigrationsTo(db, '078_end_stream_moves');

  const imps = await runSql(db, 'SELECT id, move_state, move_ticket_id FROM imps ORDER BY id');
  const sends = await runSql(db, 'SELECT imp_id FROM move_sends');

  expect({ imps, sends }).toStrictEqual({
    imps: [
      { id: 'i_moved', move_state: 'moved', move_ticket_id: null },
      { id: 'i_sent', move_state: 'moved', move_ticket_id: null },
    ],
    sends: [],
  });
});

test('it drops a stream ticket from migration 077, leaves its staged imp with no ticket, and keeps a set ticket', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '077_add_trusted_host_grants');

  await runSql(
    db,
    `INSERT INTO imps (id, name, vcpus, memory_mib, slot, ip, created_at, last_active_at, state,
       move_state, move_ticket_id)
     VALUES ('i_staged', 'web', 1, 256, 1, '10.0.0.1', 1, 1, 'stopped', 'receiving', 't_stream'),
       ('i_landed', 'db', 1, 256, 2, '10.0.0.2', 1, 1, 'stopped', NULL, 't_done'),
       ('i_set', 'cache', 1, 256, 3, '10.0.0.3', 1, 1, 'stopped', 'receiving', 't_set')`,
  );

  await runSql(
    db,
    `INSERT INTO move_tickets (id, secret_sha256, name, bytes, issued_at, stream_by, imp_id, kind,
       set_secret)
     VALUES ('t_stream', 'aa', 'web', 1, 1, 2, 'i_staged', 'stream', NULL),
       ('t_done', 'bb', 'db', 1, 1, 2, 'i_landed', 'stream', NULL),
       ('t_set', 'cc', 'cache', 1, 1, 2, 'i_set', 'set', 'secret-of-the-set')`,
  );

  await runMigrationsTo(db, '078_end_stream_moves');

  const imps = await runSql(db, 'SELECT id, move_state, move_ticket_id FROM imps ORDER BY id');
  const tickets = await runSql(db, 'SELECT id, kind FROM move_tickets');

  expect({ imps, tickets }).toStrictEqual({
    imps: [
      { id: 'i_landed', move_state: null, move_ticket_id: null },
      { id: 'i_set', move_state: 'receiving', move_ticket_id: 't_set' },
      { id: 'i_staged', move_state: 'receiving', move_ticket_id: 't_stream' },
    ],
    tickets: [{ id: 't_set', kind: 'set' }],
  });
});

test('it names an imp in a project by project and name in the commands its warning gives', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '077_add_trusted_host_grants');

  await runSql(
    db,
    `INSERT INTO imps (id, name, project, vcpus, memory_mib, slot, ip, created_at, last_active_at,
       state, move_state)
     VALUES ('i_sent', 'sample', 'shop', 1, 256, 1, '10.0.0.1', 1, 1, 'stopped', 'sending')`,
  );

  await runSql(
    db,
    `INSERT INTO move_sends (imp_id, total_bytes, created_at, step, halted)
     VALUES ('i_sent', 1, 1, 'sent', 0)`,
  );

  const logs = captureImpdLogs();

  await runMigrationsTo(db, '078_end_stream_moves');

  expect(logs.filter((line) => line.startsWith('WARNING impd.move'))).toStrictEqual([
    'WARNING impd.move imp=shop/sample the upgrade ended its move after the commit went out, and the target may hold it too: run impz move shop/sample <host> --abort here, then impz rm shop/sample here if the target holds it',
  ]);
});
