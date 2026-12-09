import { expect, test } from 'bun:test';
import { claimMoveTicketSet, writeMoveTicket } from '../../platform/db/read-move-ticket';
import { buildMockMoveTicketRow } from '../../test-utils/imp-ops/build-mock-move-ticket-row';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { runSql } from '../../test-utils/platform/run-sql';
import { createMoveTicketExpirer } from './create-move-ticket-expirer';

async function setupTest() {
  const NOW_MS = 1_800_000_000_000;

  const database = await createTestDatabase();

  const clock = { nowMs: NOW_MS };
  const expirer = createMoveTicketExpirer({ db: database.db, now: () => clock.nowMs });

  return {
    nowMs: NOW_MS,
    db: database.db,
    clock,
    reconcile: () =>
      expirer.reconcile({
        signal: new AbortController().signal,
        log: { warning: () => {} },
        startOperation: () => Promise.reject(new Error('the expirer starts no operation')),
      }),
    readIds: async () => {
      const rows = await runSql(database.db, 'SELECT id FROM move_tickets ORDER BY id');

      return rows;
    },
  };
}

test('it removes a set ticket that no read began within 30 min, and keeps one still waiting', async () => {
  const ctx = await setupTest();

  await writeMoveTicket(
    ctx.db,
    buildMockMoveTicketRow({
      id: 'waiting',
      kind: 'set',
      issued_at: ctx.nowMs,
      stream_by: ctx.nowMs + 30 * 60 * 1000,
    }),
  );

  ctx.clock.nowMs += 30 * 60 * 1000 + 1;

  await writeMoveTicket(
    ctx.db,
    buildMockMoveTicketRow({
      id: 'fresh',
      kind: 'set',
      issued_at: ctx.clock.nowMs,
      stream_by: ctx.clock.nowMs + 30 * 60 * 1000,
    }),
  );

  const result = await ctx.reconcile();

  expect({ result, ids: await ctx.readIds() }).toStrictEqual({
    result: { outcome: 'changed', summary: 'removed 1 expired set ticket(s)' },
    ids: [{ id: 'fresh' }],
  });
});

test('it keeps a ticket whose read or stream began, whatever its deadline', async () => {
  const ctx = await setupTest();

  await writeMoveTicket(
    ctx.db,
    buildMockMoveTicketRow({
      id: 'read',
      kind: 'set',
      stream_by: ctx.nowMs - 1000,
      stream_used_at: ctx.nowMs - 2000,
    }),
  );

  const result = await ctx.reconcile();

  expect({ result, ids: await ctx.readIds() }).toStrictEqual({
    result: { outcome: 'unchanged', summary: 'removed 0 expired set ticket(s)' },
    ids: [{ id: 'read' }],
  });
});

test('it keeps an unused stream ticket past its deadline, which answers a late stream as expired', async () => {
  const ctx = await setupTest();

  await writeMoveTicket(
    ctx.db,
    buildMockMoveTicketRow({ id: 'stream', kind: 'stream', stream_by: ctx.nowMs - 1 }),
  );

  await ctx.reconcile();

  const ids = await ctx.readIds();

  expect(ids).toStrictEqual([{ id: 'stream' }]);
});

test('it leaves a set ticket alone that a read claimed, past its 30 min', async () => {
  const ctx = await setupTest();

  await writeMoveTicket(
    ctx.db,
    buildMockMoveTicketRow({
      id: 'claimed',
      kind: 'set',
      set_secret: 'secret',
      issued_at: ctx.nowMs,
      stream_by: ctx.nowMs + 30 * 60 * 1000,
    }),
  );

  await claimMoveTicketSet(ctx.db, 'claimed', ctx.nowMs + 1000);

  ctx.clock.nowMs += 2 * 60 * 60 * 1000;

  await ctx.reconcile();

  const ids = await ctx.readIds();

  expect(ids).toStrictEqual([{ id: 'claimed' }]);
});
