import { expect, test } from 'bun:test';
import { roundToBlocks } from './round-to-blocks';

test.each([
  { bytes: 0, rounded: 0 },
  { bytes: 1, rounded: 1_048_576 },
  { bytes: 1_048_576, rounded: 1_048_576 },
  { bytes: 1_048_577, rounded: 2_097_152 },
])('#roundToBlocks rounds $bytes bytes up to $rounded', (row) => {
  expect(roundToBlocks(row.bytes)).toBe(row.rounded);
});
