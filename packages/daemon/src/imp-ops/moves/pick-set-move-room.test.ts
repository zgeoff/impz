import { expect, test } from 'bun:test';
import { pickSetMoveRoom } from './pick-set-move-room';

test.each([
  ['xfs', { totalBytes: 8192, fetchBytes: 4096, createBytes: 4096 }],
  ['zfs', { totalBytes: 4096, fetchBytes: 4096, createBytes: 0 }],
] as const)('it holds the room of a %s host for 4096 bytes of data', (kind, room) => {
  expect(pickSetMoveRoom(kind, 4096)).toStrictEqual(room);
});
