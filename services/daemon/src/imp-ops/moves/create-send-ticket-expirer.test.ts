import { expect, test } from 'bun:test';
import { createSetPeer } from '../../test-utils/imp-ops/create-set-peer';
import { runSql } from '../../test-utils/platform/run-sql';
import { createSendTicketExpirer } from './create-send-ticket-expirer';

async function setupTest() {
  const peer = await createSetPeer();

  await peer.publishSleep();

  const expirer = createSendTicketExpirer(peer.tickets);

  return {
    peer,
    reconcile: () =>
      expirer.reconcile({
        signal: new AbortController().signal,
        log: { warning: () => {} },
        startOperation: () => Promise.reject(new Error('the expirer starts no operation')),
      }),
    readRecord: async () => {
      const tickets = await runSql(peer.source.db, 'SELECT id FROM move_send_tickets');
      const outcomes = await runSql(peer.source.db, 'SELECT ticket_id FROM move_send_outcomes');
      const reads = await runSql(peer.source.db, 'SELECT ticket_id FROM move_send_reads LIMIT 1');

      return { tickets, outcomes, reads };
    },
  };
}

test('it reports a change when a ticket past 24 h is aborted', async () => {
  const ctx = await setupTest();

  ctx.peer.source.clock.advance(24 * 60 * 60 * 1000 + 1);

  const result = await ctx.reconcile();

  expect(result).toStrictEqual({
    outcome: 'changed',
    summary: 'aborted 1 expired send ticket(s), removed 0 finished one(s)',
  });
});

test('it reports no change while every ticket is within its 24 h', async () => {
  const ctx = await setupTest();
  const result = await ctx.reconcile();

  expect(result).toStrictEqual({
    outcome: 'unchanged',
    summary: 'aborted 0 expired send ticket(s), removed 0 finished one(s)',
  });
});

test('it removes an aborted ticket with its reads and outcome once it expired more than 7 days ago', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();
  await ctx.peer.post('abort');

  ctx.peer.source.clock.advance(8 * 24 * 60 * 60 * 1000 + 1);

  const result = await ctx.reconcile();
  const record = await ctx.readRecord();

  expect({ result, record }).toStrictEqual({
    result: {
      outcome: 'changed',
      summary: 'aborted 0 expired send ticket(s), removed 1 finished one(s)',
    },
    record: { tickets: [], outcomes: [], reads: [] },
  });
});

test('it removes a moved ticket whose done finished once it expired more than 7 days ago', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();
  await ctx.peer.post('accept');
  await ctx.peer.post('done');

  ctx.peer.source.clock.advance(8 * 24 * 60 * 60 * 1000 + 1);

  await ctx.reconcile();

  const record = await ctx.readRecord();

  expect(record).toStrictEqual({ tickets: [], outcomes: [], reads: [] });
});

test('it keeps an aborted ticket that expired exactly 7 days ago', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();
  await ctx.peer.post('abort');

  ctx.peer.source.clock.advance(8 * 24 * 60 * 60 * 1000);

  await ctx.reconcile();

  const record = await ctx.readRecord();

  expect(record).toStrictEqual({
    tickets: [{ id: 't1' }],
    outcomes: [{ ticket_id: 't1' }],
    reads: [{ ticket_id: 't1' }],
  });
});

test('it keeps a moved ticket with no done long after its expiry, since the sender keeps its files', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();
  await ctx.peer.post('accept');

  ctx.peer.source.clock.advance(30 * 24 * 60 * 60 * 1000);

  await ctx.reconcile();

  const record = await ctx.readRecord();

  expect(record).toStrictEqual({
    tickets: [{ id: 't1' }],
    outcomes: [{ ticket_id: 't1' }],
    reads: [{ ticket_id: 't1' }],
  });
});

test('it keeps a moved ticket whose done a restart cut short, long after its expiry', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();
  await ctx.peer.post('accept');

  await runSql(ctx.peer.source.db, 'UPDATE move_send_tickets SET done_requested_at = 1');

  ctx.peer.source.clock.advance(30 * 24 * 60 * 60 * 1000);

  await ctx.reconcile();

  const record = await ctx.readRecord();

  expect(record).toStrictEqual({
    tickets: [{ id: 't1' }],
    outcomes: [{ ticket_id: 't1' }],
    reads: [{ ticket_id: 't1' }],
  });
});
