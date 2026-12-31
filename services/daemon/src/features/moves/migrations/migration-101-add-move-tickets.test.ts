import { expect, test } from 'bun:test';
import { REGISTERED_MIGRATIONS } from '../../../impd/registered-migrations';
import { runMigrationsTo } from '../../../platform/db/run-migrations';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runReleasedMigrations } from '../../../test-utils/platform/run-released-migrations';
import { runSql } from '../../../test-utils/platform/run-sql';

async function setupTest() {
  const db = createUnmigratedDatabase();

  await runReleasedMigrations(db);
  await runMigrationsTo(db, '100_move_prepared_sessions', REGISTERED_MIGRATIONS);

  return {
    db,
    migrate: () => runMigrationsTo(db, '101_add_move_tickets', REGISTERED_MIGRATIONS),
    writeSend: (id: string, doneAtMs: number | null) =>
      runSql(
        db,
        `INSERT INTO move_send_tickets (id, secret_sha256, imp_id, imp_name, imp_project,
           peer_issuer, set_name, phase, issued_at, expires_at, done_at)
         VALUES (?, 'hash-' || ?, 'i_' || ?, 'web', 'shop', 'host:b', 'move/' || ?, 'committed', 1,
           2, ?)`,
        [id, id, id, id, doneAtMs],
      ),
    writeOutcome: (id: string, outcome: string) =>
      runSql(db, 'INSERT INTO move_send_outcomes (ticket_id, outcome, at_ms) VALUES (?, ?, 4)', [
        id,
        outcome,
      ]),
    writeReceive: (id: string, impID: string | null, committedAtMs: number | null) =>
      runSql(
        db,
        `INSERT INTO move_tickets (id, secret_sha256, name, project, bytes, issued_at, stream_by,
           stream_used_at, imp_id, kind, peer_issuer, committed_at)
         VALUES (?, 'hash-' || ?, 'inbound', 'shop', 1, 1, 2, 3, ?, 'set', 'host:a', ?)`,
        [id, id, impID, committedAtMs],
      ),
    writeClaimedImp: () =>
      runSql(
        db,
        `INSERT INTO imps (id, name, state, slot, ip, vcpus, memory_mib, created_at,
           last_active_at, claim_feature, claim_key, claim_owner_may, claim_hidden, claim_refusal)
         VALUES ('i_ash', 'ash', 'stopped', 1, '10.66.0.2', 1, 256, 1, 1, 'moves', 'gone/t_ash',
           'remove', 1, '{"kind":"refused","code":"MOVED","message":"it moved"}')`,
      ),
  };
}

test('it gives each ended ticket its last phase, and keeps each hand-over on record', async () => {
  const ctx = await setupTest();

  await ctx.writeSend('t_confirmed', 5);
  await ctx.writeOutcome('t_confirmed', 'moved');
  await ctx.writeSend('t_gone', null);
  await ctx.writeOutcome('t_gone', 'moved');
  await ctx.writeSend('t_aborted', null);
  await ctx.writeOutcome('t_aborted', 'aborted');
  await ctx.writeReceive('t_here', 'i_here', 6);
  await ctx.writeReceive('t_dropped', 'i_dropped', null);
  await ctx.writeReceive('t_unused', null, null);
  await ctx.migrate();

  expect({
    sent: await runSql(ctx.db, 'SELECT * FROM send_tickets ORDER BY id'),
    received: await runSql(ctx.db, 'SELECT * FROM receive_tickets ORDER BY id'),
    handedOver: await runSql(ctx.db, 'SELECT * FROM move_handovers ORDER BY ticket_id'),
  }).toStrictEqual({
    sent: [
      {
        id: 't_aborted',
        imp_id: 'i_t_aborted',
        imp_name: 'web',
        imp_project: 'shop',
        peer: 'host:b',
        sent_by: null,
        phase: 'aborted',
        move_index: null,
        rights: null,
        why: null,
        left_behind: '[]',
        created_at_ms: 1,
        changed_at_ms: 4,
        read_at_ms: null,
      },
      {
        id: 't_confirmed',
        imp_id: 'i_t_confirmed',
        imp_name: 'web',
        imp_project: 'shop',
        peer: 'host:b',
        sent_by: null,
        phase: 'removed',
        move_index: null,
        rights: null,
        why: null,
        left_behind: '[]',
        created_at_ms: 1,
        changed_at_ms: 5,
        read_at_ms: null,
      },
      {
        id: 't_gone',
        imp_id: 'i_t_gone',
        imp_name: 'web',
        imp_project: 'shop',
        peer: 'host:b',
        sent_by: null,
        phase: 'removed',
        move_index: null,
        rights: null,
        why: null,
        left_behind: '[]',
        created_at_ms: 1,
        changed_at_ms: 4,
        read_at_ms: null,
      },
    ],
    received: [
      {
        id: 't_dropped',
        imp_id: 'i_dropped',
        imp_name: 'inbound',
        imp_project: 'shop',
        peer: 'host:a',
        phase: 'dropped',
        opened: null,
        why: null,
        left_behind: '[]',
        created_at_ms: 1,
        changed_at_ms: 3,
      },
      {
        id: 't_here',
        imp_id: 'i_here',
        imp_name: 'inbound',
        imp_project: 'shop',
        peer: 'host:a',
        phase: 'done',
        opened: null,
        why: null,
        left_behind: '[]',
        created_at_ms: 1,
        changed_at_ms: 6,
      },
    ],
    handedOver: [
      { ticket_id: 't_confirmed', imp_id: 'i_t_confirmed', at_ms: 4 },
      { ticket_id: 't_gone', imp_id: 'i_t_gone', at_ms: 4 },
    ],
  });
});

test('it stops on each open ticket and an imp in a move, names them and changes nothing', async () => {
  const ctx = await setupTest();

  await ctx.writeSend('t_open', null);
  await ctx.writeClaimedImp();
  await ctx.writeReceive('t_arrived', 'i_arrived', 6);

  await runSql(
    ctx.db,
    `INSERT INTO operations (id, kind, principal, params, state, cancel_requested, revision,
       created_at)
     VALUES ('o_arrived', 'move-receive', 'impd', '{"ticketId":"t_arrived"}', 'running', 0, 0, 1)`,
  );

  await expect(ctx.migrate()).rejects.toThrow(
    'settle each of these, then upgrade: imp ash (i_ash) is moving between hosts; ticket t_arrived brought imp inbound (i_arrived), and the host that sent it has not heard yet; ticket t_open still offers imp web (i_t_open) to another host',
  );

  const state = await runSql(
    ctx.db,
    `SELECT max(name) AS last,
       (SELECT count(*) FROM sqlite_schema WHERE name IN ('send_tickets', 'receive_tickets')) AS added
     FROM kysely_migration`,
  );

  expect(state).toStrictEqual([{ last: '100_move_prepared_sessions', added: 0 }]);
});
