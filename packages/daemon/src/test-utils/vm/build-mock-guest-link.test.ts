import { expect, test } from 'bun:test';
import { buildMockGuestLink } from './build-mock-guest-link';

test('it builds a default guest link with no IPv6', () => {
  expect(buildMockGuestLink()).toStrictEqual({
    ip: '10.0.0.2/30',
    gateway: '10.0.0.1',
    mac: '06:00:0a:00:00:02',
    gatewayMac: '06:00:0a:00:00:01',
    ip6: null,
    gateway6: null,
  });
});

test('it takes overrides', () => {
  expect(buildMockGuestLink({ ip6: 'fd00::2/64' }).ip6).toBe('fd00::2/64');
});
