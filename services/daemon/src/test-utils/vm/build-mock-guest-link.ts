import type { GuestLink } from '../../core/drivers/network/slot-lease';

export function buildMockGuestLink(overrides: Partial<GuestLink> = {}): GuestLink {
  return {
    ip: '10.0.0.2/30',
    gateway: '10.0.0.1',
    mac: '06:00:0a:00:00:02',
    gatewayMac: '06:00:0a:00:00:01',
    ip6: null,
    gateway6: null,
    ...overrides,
  };
}
