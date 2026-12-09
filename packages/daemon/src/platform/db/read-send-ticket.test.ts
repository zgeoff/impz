import { expect, test } from 'bun:test';
import { createSetPeer } from '../../test-utils/imp-ops/create-set-peer';
import { readLatestSendTicket } from './read-send-ticket';
import { writeSendOutcome } from './write-send-outcome';

async function setupTest() {
  const peer = await createSetPeer();

  const db = peer.source.db;

  return {
    db,
    writeTicket: (id: string) =>
      db
        .insertInto('move_send_tickets')
        .values({
          id,
          secret_sha256: `${id}-hash`,
          imp_id: 'imp-a',
          imp_name: 'imp-a',
          peer_issuer: 'issuer',
          set_name: `move/${id}`,
          phase: 'open',
          issued_at: 1000,
          expires_at: 5000,
        })
        .execute(),
    writeAborted: (id: string) =>
      writeSendOutcome(db, id, 'aborted', { atMs: 1001, bound: 'any-time' }),
  };
}

test('#readLatestSendTicket returns the ticket with no outcome over an aborted one issued at the same time', async () => {
  const ctx = await setupTest();

  // the aborted ticket has the larger id, which would win a tie on the id
  await ctx.writeTicket('z-old');
  await ctx.writeAborted('z-old');
  await ctx.writeTicket('a-live');

  const latest = await readLatestSendTicket(ctx.db, 'imp-a');

  expect(latest?.id).toBe('a-live');
});

test('#readLatestSendTicket returns the later recorded of two tickets issued at the same time', async () => {
  const ctx = await setupTest();

  await ctx.writeTicket('z-first');
  await ctx.writeTicket('a-second');

  const latest = await readLatestSendTicket(ctx.db, 'imp-a');

  expect(latest?.id).toBe('a-second');
});
