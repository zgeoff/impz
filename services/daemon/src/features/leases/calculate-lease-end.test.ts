import { expect, test } from 'bun:test';
import { calculateAwakeUntil, calculateHoldEnd, calculateLeaseEnd } from './calculate-lease-end';
import { buildMockLeaseRow } from './test-utils/build-mock-lease-row';

test.each([
  { title: 'the new end of a lease that ends sooner', until: 30_000, end: 70_000 },
  { title: 'the old end of a lease that ends later', until: 90_000, end: 90_000 },
  { title: 'no end for a lease that has none', until: null, end: null },
])('#calculateLeaseEnd keeps $title', (row) => {
  const live = buildMockLeaseRow({ until: row.until });

  expect(calculateLeaseEnd(live, 10_000, 60)).toBe(row.end);
});

test('#calculateLeaseEnd counts a new lease from now', () => {
  expect(calculateLeaseEnd(undefined, 10_000, 60)).toBe(70_000);
});

test.each([
  { title: 'the time a hold asks for', seconds: 60, end: 70_000 },
  { title: 'the last time a Date holds', seconds: 8_639_999_999_990, end: 8_640_000_000_000_000 },
  { title: 'no end past the last time a Date holds', seconds: 8_639_999_999_991, end: null },
])('#calculateHoldEnd gives $title', (row) => {
  expect(calculateHoldEnd(10_000, row.seconds)).toBe(row.end);
});

test('#calculateAwakeUntil answers null for no leases', () => {
  expect(calculateAwakeUntil([])).toBeNull();
});
