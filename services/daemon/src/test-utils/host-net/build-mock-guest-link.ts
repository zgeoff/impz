import type { GuestLink } from '../../core/drivers/network/slot-lease';

// The link of slot 0 of the default subnet, with IPv6 on a fixed prefix.
export function buildMockGuestLink(overrides: Partial<GuestLink> = {}): GuestLink {
  return {
    ip: '10.66.0.2/30',
    gateway: '10.66.0.1',
    mac: '06:00:0a:42:00:02',
    gatewayMac: '06:01:0a:42:00:01',
    ip6: 'fd12:3456:789a::a42:2/128',
    gateway6: 'fe80::1',
    ...overrides,
  };
}
