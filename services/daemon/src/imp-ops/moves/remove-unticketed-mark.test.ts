import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { createImp, readImpById } from '../../platform/db/list-imps';
import { readSendTicket } from '../../platform/db/read-send-ticket';
import { toClaimKey } from '../../platform/db/to-imp-claim';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { createSetPeer } from '../../test-utils/imp-ops/create-set-peer';
import { createTestMoveClaims } from '../../test-utils/imp-ops/create-test-move-claims';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { updateImpMove } from '../../test-utils/platform/seed-move-claim';
import { removeMarkOrAbortTicket, removeUnticketedMark } from './remove-unticketed-mark';

async function setupTest() {
  const peer = await createSetPeer();

  const db = peer.source.db;

  const claims = await createTestMoveClaims(db);

  return {
    ...peer,
    db,
    claims,
    writeUnticketed: async () => {
      await createImp(db, buildMockNewImp({ id: peer.impId, name: 'imp-a' }));

      return updateImpMove(db, peer.impId, 'sending');
    },
  };
}

test('it leaves the mark and the ticket in place when a ticket is open for the imp', async () => {
  const ctx = await setupTest();

  await ctx.publishSleep();

  const isCleared = await removeUnticketedMark(ctx, ctx.impId, 'starting/seed');
  const imp = await readImpById(ctx.db, ctx.impId);

  expect({ isCleared, moveState: imp?.moveState }).toStrictEqual({
    isCleared: false,
    moveState: 'sending',
  });
});

test('it takes the mark off an imp that has no ticket', async () => {
  const ctx = await setupTest();

  await ctx.writeUnticketed();

  const isCleared = await removeUnticketedMark(ctx, ctx.impId, 'starting/seed');
  const imp = await readImpById(ctx.db, ctx.impId);

  expect({ isCleared, moveState: imp?.moveState }).toStrictEqual({
    isCleared: true,
    moveState: null,
  });
});

test('it aborts the ticket that a start recorded after the abort read its claim', async () => {
  const ctx = await setupTest();

  await ctx.publishSleep();

  const marked = await readImpById(ctx.db, ctx.impId);

  invariant(marked);

  await removeMarkOrAbortTicket(ctx, marked, 'starting/seed');

  const imp = await readImpById(ctx.db, ctx.impId);
  const ticket = await readSendTicket(ctx.db, 't1');

  expect({ claim: imp?.claim, outcome: ticket?.outcome }).toStrictEqual({
    claim: undefined,
    outcome: 'aborted',
  });
});

test('it leaves a later start holding the imp when a stale abort runs', async () => {
  const ctx = await setupTest();
  const first = await ctx.writeUnticketed();

  await withImpTransaction(ctx.db, (trx) =>
    ctx.claims.writeClaim(trx, first, 'starting/seed', 'starting/second'),
  );

  const abort = removeMarkOrAbortTicket(ctx, first, 'starting/seed');

  await expect(abort).rejects.toMatchObject({ code: 'CLAIM_CHANGED' });

  const current = await readImpById(ctx.db, ctx.impId);

  expect(toClaimKey(current?.claim)).toStrictEqual({
    feature: 'moves',
    key: 'starting/second',
  });
});
