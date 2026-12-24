import { expect, test } from 'bun:test';
import { resolveRestoredCpuLimit } from './resolve-restored-cpu-limit';

test.each([
  [null, { limit: null, lowered: null }],
  [0.5, { limit: 0.5, lowered: null }],
  [8, { limit: 8, lowered: null }],
  [8.5, { limit: 8, lowered: { from: 8.5, to: 8 } }],
])('it restores the CPU limit %p on a host with 8 cores as %p', (backedUp, restored) => {
  expect(resolveRestoredCpuLimit(backedUp, 8)).toStrictEqual(restored);
});
