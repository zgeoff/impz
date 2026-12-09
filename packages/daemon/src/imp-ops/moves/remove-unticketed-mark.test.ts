import { expect, test } from 'bun:test';
import { readImpById } from '../../platform/db/list-imps';
import { createSetPeer } from '../../test-utils/imp-ops/create-set-peer';
import { removeUnticketedMark } from './remove-unticketed-mark';

test('it leaves the mark and the ticket in place when a ticket is open for the imp', async () => {
  const peer = await createSetPeer();

  await peer.publishSleep();

  const isCleared = await removeUnticketedMark(peer.source.db, peer.impId);
  const imp = await readImpById(peer.source.db, peer.impId);

  expect({ isCleared, moveState: imp?.moveState }).toStrictEqual({
    isCleared: false,
    moveState: 'sending',
  });
});

test('it takes the mark off an imp that has no ticket', async () => {
  const peer = await createSetPeer();

  await peer.openSend('t2.secret');
  await peer.source.db.deleteFrom('move_send_tickets').execute();

  const isCleared = await removeUnticketedMark(peer.source.db, peer.impId);
  const imp = await readImpById(peer.source.db, peer.impId);

  expect({ isCleared, moveState: imp?.moveState }).toStrictEqual({
    isCleared: true,
    moveState: null,
  });
});
