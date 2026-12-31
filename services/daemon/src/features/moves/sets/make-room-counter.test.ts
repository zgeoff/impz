import { expect, test } from 'bun:test';
import { makeRoomCounter } from './make-room-counter';
import type { RoomWrite } from './make-room-counter';

interface RefusedCase {
  readonly title: string;
  readonly room: number;
  readonly writes: readonly RoomWrite[];
}

interface AcceptedCase {
  readonly title: string;
  readonly room: number | null;
  readonly writes: readonly RoomWrite[];
}

test.each<RefusedCase>([
  {
    title: 'two 4 KiB writes in two different 1 MiB blocks against a 1 MiB room',
    room: 1_048_576,
    writes: [
      { file: 'disk', offset: 0, length: 4096 },
      { file: 'disk', offset: 1_048_576, length: 4096 },
    ],
  },
  {
    title: 'a write that spans a block boundary against a 1 MiB room',
    room: 1_048_576,
    writes: [{ file: 'disk', offset: 1_048_576 - 2048, length: 4096 }],
  },
  {
    title: 'one write in each of two files against a 1 MiB room',
    room: 1_048_576,
    writes: [
      { file: 'disk', offset: 0, length: 4096 },
      { file: 'mem', offset: 0, length: 4096 },
    ],
  },
])('#makeRoomCounter refuses $title', (row) => {
  const count = makeRoomCounter('set-1', row.room);

  expect(() => {
    for (const write of row.writes) {
      count(write);
    }
  }).toThrowWithMessage(
    Error,
    `set set-1 holds more data than the ${String(row.room)} bytes of room its fetch holds`,
  );
});

test.each<AcceptedCase>([
  {
    title: 'many writes inside one 1 MiB block against a 1 MiB room',
    room: 1_048_576,
    writes: [
      { file: 'disk', offset: 0, length: 4096 },
      { file: 'disk', offset: 8192, length: 4096 },
      { file: 'disk', offset: 4096, length: 4096 },
      { file: 'disk', offset: 1_048_576 - 4096, length: 4096 },
    ],
  },
  {
    title: 'a write that spans a block boundary against a 2 MiB room',
    room: 2_097_152,
    writes: [{ file: 'disk', offset: 1_048_576 - 2048, length: 4096 }],
  },
  {
    title: 'any write when no room is named',
    room: null,
    writes: [
      { file: 'disk', offset: 0, length: 4096 },
      { file: 'disk', offset: 8_388_608, length: 4096 },
    ],
  },
])('#makeRoomCounter accepts $title', (row) => {
  const count = makeRoomCounter('set-1', row.room);

  expect(() => {
    for (const write of row.writes) {
      count(write);
    }
  }).not.toThrow();
});
