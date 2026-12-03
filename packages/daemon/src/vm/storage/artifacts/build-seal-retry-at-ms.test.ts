import { expect, test } from 'bun:test';
import { buildSealRetryAtMs } from './build-seal-retry-at-ms';

test.each([
  [1, 1_010_000],
  [2, 1_020_000],
  [3, 1_040_000],
  [30, 1_600_000],
])('#buildSealRetryAtMs waits for the backoff after %p failures', (failures, expected) => {
  expect(buildSealRetryAtMs(failures, 1_000_000)).toBe(expected);
});
