import { expect, test } from 'bun:test';
import { createSetPeer } from '../../test-utils/imp-ops/create-set-peer';
import { writeSendOutcome } from './write-send-outcome';

async function setupTest() {
  const peer = await createSetPeer();

  await peer.publishSleep();

  return peer;
}

test('it answers the outcome that the first write recorded to a later write of the other outcome', async () => {
  const peer = await setupTest();

  await writeSendOutcome(peer.source.db, 't1', 'moved', 1);

  const second = await writeSendOutcome(peer.source.db, 't1', 'aborted', 2);

  expect(second).toBe('moved');
});

test('it keeps the time of the first write', async () => {
  const peer = await setupTest();

  await writeSendOutcome(peer.source.db, 't1', 'aborted', 1);
  await writeSendOutcome(peer.source.db, 't1', 'aborted', 2);

  const rows = await peer.source.db.selectFrom('move_send_outcomes').selectAll().execute();

  expect(rows).toStrictEqual([{ ticket_id: 't1', outcome: 'aborted', at_ms: 1 }]);
});
