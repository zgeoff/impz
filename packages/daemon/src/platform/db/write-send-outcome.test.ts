import { expect, test } from 'bun:test';
import { createSetPeer } from '../../test-utils/imp-ops/create-set-peer';
import { readSendTicket } from './read-send-ticket';
import { writeSendOutcome } from './write-send-outcome';

async function setupTest() {
  const peer = await createSetPeer();

  await peer.publishSleep();

  return {
    peer,
    readOutcomes: () => peer.source.db.selectFrom('move_send_outcomes').selectAll().execute(),
    readExpiresAtMs: async () => {
      const ticket = await readSendTicket(peer.source.db, 't1');

      return ticket?.expires_at ?? 0;
    },
  };
}

test('it answers the outcome that the first write recorded to a later write of the other outcome', async () => {
  const ctx = await setupTest();

  await writeSendOutcome(ctx.peer.source.db, 't1', 'moved', { atMs: 1, bound: 'before-expiry' });

  const second = await writeSendOutcome(ctx.peer.source.db, 't1', 'aborted', {
    atMs: 2,
    bound: 'before-expiry',
  });

  expect(second).toBe('moved');
});

test('it keeps the time of the first write', async () => {
  const ctx = await setupTest();

  await writeSendOutcome(ctx.peer.source.db, 't1', 'aborted', { atMs: 1, bound: 'any-time' });
  await writeSendOutcome(ctx.peer.source.db, 't1', 'aborted', { atMs: 2, bound: 'any-time' });

  const outcomes = await ctx.readOutcomes();

  expect(outcomes).toStrictEqual([{ ticket_id: 't1', outcome: 'aborted', at_ms: 1 }]);
});

test('it writes no outcome bound to the expiry at the moment the ticket expires, and answers null', async () => {
  const ctx = await setupTest();
  const expiresAtMs = await ctx.readExpiresAtMs();

  const written = await writeSendOutcome(ctx.peer.source.db, 't1', 'moved', {
    atMs: expiresAtMs,
    bound: 'before-expiry',
  });

  const outcomes = await ctx.readOutcomes();

  expect({ written, outcomes }).toStrictEqual({
    written: null,
    outcomes: [],
  });
});

test('it writes an outcome bound to the expiry 1 ms before the ticket expires', async () => {
  const ctx = await setupTest();
  const expiresAtMs = await ctx.readExpiresAtMs();

  const written = await writeSendOutcome(ctx.peer.source.db, 't1', 'moved', {
    atMs: expiresAtMs - 1,
    bound: 'before-expiry',
  });

  expect(written).toBe('moved');
});

test('it writes an outcome at any time after the ticket expired', async () => {
  const ctx = await setupTest();
  const expiresAtMs = await ctx.readExpiresAtMs();

  const written = await writeSendOutcome(ctx.peer.source.db, 't1', 'aborted', {
    atMs: expiresAtMs + 1,
    bound: 'any-time',
  });

  expect(written).toBe('aborted');
});
