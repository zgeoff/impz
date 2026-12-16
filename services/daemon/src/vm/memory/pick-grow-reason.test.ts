import { expect, test } from 'bun:test';
import { pickGrowReason } from './pick-grow-reason';

test.each([
  { name: 'low memory alone', available: 100, swapping: null, expected: { kind: 'low' } },
  {
    name: 'swapping alone',
    available: 400,
    swapping: { mibPerS: 2, source: 'swap-in' as const },
    expected: { kind: 'swapping', mibPerS: 2, source: 'swap-in' },
  },
  {
    name: 'both low memory and swapping, low memory first',
    available: 100,
    swapping: { mibPerS: 2, source: 'swap-in' as const },
    expected: { kind: 'low' },
  },
  { name: 'neither', available: 400, swapping: null, expected: null },
])('#pickGrowReason picks $name', (row) => {
  expect(
    pickGrowReason({ totalMib: 1000, availableMib: row.available }, row.swapping),
  ).toStrictEqual(row.expected);
});
