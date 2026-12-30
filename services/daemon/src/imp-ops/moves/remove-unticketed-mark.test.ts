import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { createImp, readImpById } from '../../platform/db/list-imps';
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
  const claims = createTestMoveClaims(db);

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
  const peer = await createSetPeer();

  await peer.publishSleep();

  const isCleared = await removeUnticketedMark(
    { db: peer.source.db, claims: createTestMoveClaims(peer.source.db) },
    peer.impId,
    `orphan-start/${peer.impId}`,
  );

  const imp = await readImpById(peer.source.db, peer.impId);

  expect({ isCleared, moveState: imp?.moveState }).toStrictEqual({
    isCleared: false,
    moveState: 'sending',
  });
});

test('it takes the mark off an imp that has no ticket', async () => {
  const peer = await setupTest();

  await peer.writeUnticketed();

  const isCleared = await removeUnticketedMark(
    { db: peer.source.db, claims: createTestMoveClaims(peer.source.db) },
    peer.impId,
    `orphan-start/${peer.impId}`,
  );

  const imp = await readImpById(peer.source.db, peer.impId);

  expect({ isCleared, moveState: imp?.moveState }).toStrictEqual({
    isCleared: true,
    moveState: null,
  });
});

test('it leaves a different start holding the imp when a stale abort runs', async () => {
  const peer = await setupTest();

  const db = peer.source.db;
  const claims = peer.claims;

  const unticketed = await peer.writeUnticketed();

  await withImpTransaction(db, (trx) =>
    claims.writeClaim(trx, unticketed, `orphan-start/${peer.impId}`, 'starting/first'),
  );

  const first = await readImpById(db, peer.impId);

  invariant(first);

  await withImpTransaction(db, (trx) =>
    claims.writeClaim(trx, first, 'starting/first', 'starting-ticket/second/t3'),
  );

  const abort = removeMarkOrAbortTicket(
    { db, claims, tickets: peer.tickets },
    first,
    'starting/first',
  );

  await expect(abort).rejects.toMatchObject({ code: 'CONFLICT' });

  const current = await readImpById(db, peer.impId);

  expect(toClaimKey(current?.claim)).toStrictEqual({
    feature: 'moves',
    key: 'starting-ticket/second/t3',
  });
});
