import { expect, test } from 'bun:test';
import { toStreamBound } from './to-stream-bound';

test.each([
  [0, 64 * 1024 * 1024],
  [1000, 1100 + 64 * 1024 * 1024],
  [1001, 1102 + 64 * 1024 * 1024],
])('it bounds an estimate of %i bytes at %i', (estimateBytes, bound) => {
  expect(toStreamBound(estimateBytes)).toBe(bound);
});
