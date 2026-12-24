import { expect, test } from 'bun:test';
import { isBlockingLease, isHeldBy, isLiveLease } from './is-blocking-lease';
import { buildMockLeaseHolder } from './test-utils/build-mock-lease-holder';

test.each([
  { principal: 'token:a', label: 'job', isBlocking: true },
  { principal: 'token:a', label: 'hold', isBlocking: false },
  { principal: 'legacy', label: 'job', isBlocking: false },
  { principal: 'legacy', label: 'hold', isBlocking: false },
])('#isBlockingLease answers $isBlocking for a $principal lease labelled $label', (row) => {
  expect(isBlockingLease(row)).toBe(row.isBlocking);
});

test.each([
  { title: 'just before its end', until: 60_001, isLive: true },
  { title: 'at its end', until: 60_000, isLive: false },
  { title: 'with no end', until: null, isLive: true },
])('#isLiveLease answers $isLive for a lease $title', (row) => {
  expect(isLiveLease({ until: row.until }, 60_000)).toBe(row.isLive);
});

test('#isHeldBy gives nobody a lease from before leases had holders', () => {
  const holder = buildMockLeaseHolder('service:legacy', 'legacy');

  expect(isHeldBy({ principal: 'legacy' }, holder)).toBeFalse();
});
