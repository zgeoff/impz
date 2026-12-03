import { expect, test } from 'bun:test';
import { buildMockGuestLink } from './build-mock-guest-link';

test('it builds the link of slot 0 with IPv6', () => {
  expect(buildMockGuestLink()).toMatchObject({ ip: '10.66.0.2/30', gateway6: 'fe80::1' });
});

test('it takes an override', () => {
  expect(buildMockGuestLink({ ip6: null }).ip6).toBeNull();
});
