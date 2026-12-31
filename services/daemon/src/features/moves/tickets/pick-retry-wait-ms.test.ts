import { expect, test } from 'bun:test';
import { pickRetryWaitMs } from './pick-retry-wait-ms';

test.each([
  [0, 1000],
  [1, 2000],
  [5, 32_000],
  [6, 60_000],
  [40, 60_000],
])('it waits after %d failures for %d ms', (failures, waitMs) => {
  expect(pickRetryWaitMs(failures)).toBe(waitMs);
});
