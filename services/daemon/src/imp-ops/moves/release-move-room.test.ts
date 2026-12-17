import { expect, test } from 'bun:test';
import { createRoomHolds } from './create-room-holds';
import { releaseMoveRoom } from './release-move-room';

test('#releaseMoveRoom lets go of the ticket room and the replay room, and twice does no harm', async () => {
  const holds = createRoomHolds({
    withRoom: (_bytes, run) => run(),
  });

  await holds.reserve('ticket-a', 10);
  await holds.reserve('ticket-a/replay', 10);
  await holds.reserve('ticket-b', 10);

  releaseMoveRoom(holds, 'ticket-a');
  releaseMoveRoom(holds, 'ticket-a');

  expect({
    ticket: holds.isHeld('ticket-a'),
    replay: holds.isHeld('ticket-a/replay'),
    other: holds.isHeld('ticket-b'),
  }).toStrictEqual({ ticket: false, replay: false, other: true });
});
