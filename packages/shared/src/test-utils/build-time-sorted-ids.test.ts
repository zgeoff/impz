import { expect, test } from 'bun:test';
import { buildTimeSortedIds } from './build-time-sorted-ids';

test('it gives IDs that sort by the time they were given', () => {
  const ids = buildTimeSortedIds();
  const first = ids.next(1_800_000_000_000);
  const second = ids.next(1_800_000_001_000);

  expect({
    isUuid: /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(first),
    sorted: first < second,
  }).toStrictEqual({ isUuid: true, sorted: true });
});
