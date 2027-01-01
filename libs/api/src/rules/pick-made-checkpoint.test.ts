import { expect, test } from 'bun:test';
import { buildMockCheckpoint } from '../test-utils/build-mock-checkpoint';
import { pickMadeCheckpoint } from './pick-made-checkpoint';

test.each<[string, number[], number | null, number | undefined]>([
  ['the one made while the work ran', [20, 5], 30, 20],
  ['the older of two when the newer one came after the work', [40, 20], 30, 20],
  ['the newest since the start when the work has no end', [40, 20], null, 40],
  ['one made in the same moment as the start', [10], 30, 10],
  ['one made in the same moment as the end', [30], 30, 30],
  ['none when its own is removed', [40, 5], 30, undefined],
])('#pickMadeCheckpoint picks %s', (_label, madeAt, endedAtMs, expected) => {
  const checkpoints = madeAt.map((atMs) => buildMockCheckpoint({ createdAt: new Date(atMs) }));

  const made = pickMadeCheckpoint(checkpoints, {
    createdAt: new Date(10),
    endedAt: endedAtMs === null ? null : new Date(endedAtMs),
  });

  expect(made?.createdAt.getTime()).toBe(expected);
});
