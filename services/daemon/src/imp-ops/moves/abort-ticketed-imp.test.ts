import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { readImpById } from '../../platform/db/list-imps';
import { createSetPeer } from '../../test-utils/imp-ops/create-set-peer';
import { abortTicketedImp } from './abort-ticketed-imp';

async function setupTest() {
  const peer = await createSetPeer();

  await peer.publishSleep();

  return {
    peer,
    abort: async () => {
      const ticket = await peer.tickets.readImpTicket(peer.impId);
      const imp = await readImpById(peer.source.db, peer.impId);

      invariant(ticket !== undefined && imp !== undefined, 'the imp has an open ticket');

      return abortTicketedImp(peer.tickets, imp, ticket);
    },
  };
}

test('it frees an imp whose ticket has no outcome', async () => {
  const ctx = await setupTest();

  await ctx.abort();

  const imp = await readImpById(ctx.peer.source.db, ctx.peer.impId);

  expect(imp?.moveState).toBeNull();
});

test('it frees an imp whose ticket expired before the expiry recorded an outcome', async () => {
  const ctx = await setupTest();

  ctx.peer.source.clock.advance(24 * 60 * 60 * 1000 + 1);

  await ctx.abort();

  const imp = await readImpById(ctx.peer.source.db, ctx.peer.impId);

  expect(imp?.moveState).toBeNull();
});

test('it refuses an imp whose ticket has moved, and leaves it moved', async () => {
  const ctx = await setupTest();

  await ctx.peer.readSet();
  await ctx.peer.post('accept');

  const aborting = ctx.abort();

  await expect(aborting).rejects.toMatchObject({ code: 'CONFLICT' });

  await Promise.allSettled([aborting]);

  const imp = await readImpById(ctx.peer.source.db, ctx.peer.impId);

  expect(imp?.moveState).toBe('moved');
});
