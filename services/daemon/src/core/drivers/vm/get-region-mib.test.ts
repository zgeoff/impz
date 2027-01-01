import { expect, test } from 'bun:test';
import { getRegionMib } from './get-region-mib';

test.each([
  ['an imp that does not grow', 512, 512, 0],
  ['growth of exactly one slot', 512, 640, 128],
  ['growth past a slot, rounded up to whole slots', 512, 700, 256],
])('it gives %s its region', (_label, memoryMib, maxMemoryMib, regionMib) => {
  expect(getRegionMib(memoryMib, maxMemoryMib)).toBe(regionMib);
});
