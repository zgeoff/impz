import { expect, test } from 'bun:test';
import { pickDiskSwap } from './pick-disk-swap';

test.each([
  { disk: '1', stage: '2', expected: 'replace' },
  { disk: null, stage: '2', expected: 'install' },
  { disk: '2', stage: null, expected: 'swapped' },
  { disk: '1', stage: null, expected: 'unchanged' },
  { disk: null, stage: null, expected: 'unsettled' },
  { disk: '1', stage: '3', expected: 'unchanged' },
  { disk: null, stage: '3', expected: 'unsettled' },
  { disk: '2', stage: '3', expected: 'swapped' },
])('it chooses $expected with disk $disk and stage $stage for mark 2', (row) => {
  expect(pickDiskSwap(row.disk, row.stage, '2')).toBe(row.expected);
});
