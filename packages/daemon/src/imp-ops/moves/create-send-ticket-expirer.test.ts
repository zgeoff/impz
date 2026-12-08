import { expect, test } from 'bun:test';
import { createSetPeer } from '../../test-utils/imp-ops/create-set-peer';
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
  };
}

test('it reports a change when a ticket past 24 h is aborted', async () => {
  const ctx = await setupTest();

  ctx.peer.source.clock.advance(24 * 60 * 60 * 1000 + 1);

  const result = await ctx.reconcile();

  expect(result).toStrictEqual({ outcome: 'changed', summary: 'aborted 1 expired send ticket(s)' });
});

test('it reports no change while every ticket is within its 24 h', async () => {
  const ctx = await setupTest();
  const result = await ctx.reconcile();

  expect(result).toStrictEqual({
    outcome: 'unchanged',
    summary: 'aborted 0 expired send ticket(s)',
  });
});
