import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { readSendTicket } from '../../platform/db/read-send-ticket';
import { createSetPeer } from '../../test-utils/imp-ops/create-set-peer';
import { runSql } from '../../test-utils/platform/run-sql';
import { writeSendFetched } from './write-send-fetched';

async function setupTest() {
  const peer = await createSetPeer();

  await peer.publishSleep();

  return {
    peer,
    readTicket: async () => {
      const ticket = await readSendTicket(peer.source.db, 't1');

      invariant(ticket !== undefined, 'the ticket exists');

      return ticket;
    },
  };
}

test('it moves an open ticket whose reads make a whole fetch to fetched', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();

  await runSql(ctx.peer.source.db, "UPDATE move_send_tickets SET phase = 'open'");

  const open = await ctx.readTicket();

  await writeSendFetched(ctx.peer.source.db, open, () => open.expires_at - 1);

  const ticket = await ctx.readTicket();

  expect(ticket.phase).toBe('fetched');
});

test('it reads the clock after its own read of the ticket', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();

  await runSql(ctx.peer.source.db, "UPDATE move_send_tickets SET phase = 'open'");

  const open = await ctx.readTicket();

  const reads: string[] = [];

  const writing = writeSendFetched(ctx.peer.source.db, open, () => {
    reads.push('clock');

    return open.expires_at - 1;
  });

  reads.push('after call');

  await writing;

  expect(reads).toStrictEqual(['after call', 'clock']);
});

test('it refuses with GONE and writes no phase when the ticket expired before the write', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();

  await runSql(ctx.peer.source.db, "UPDATE move_send_tickets SET phase = 'open'");

  const open = await ctx.readTicket();

  const writing = writeSendFetched(ctx.peer.source.db, open, () => open.expires_at);

  expect(writing).rejects.toMatchObject({ code: 'GONE' });

  await Promise.allSettled([writing]);

  const ticket = await ctx.readTicket();

  expect(ticket.phase).toBe('open');
});
