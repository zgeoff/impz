import type { SlotLease } from '../../core/drivers/network/slot-lease';

// Slot 0 of the default subnet, 10.66.0.0/16, has the guest address 10.66.0.2, so the two go
// together.
export function buildMockSlotLease(overrides: Partial<SlotLease> = {}): SlotLease {
  return {
    slot: 0,
    impId: 'imp-a',
    leaseId: 'lease-1',
    state: 'open',
    outsideIp: '10.66.0.2',
    outsideIp6: null,
    link: {
      ip: '10.66.0.2/30',
      gateway: '10.66.0.1',
      mac: '06:00:0a:42:00:02',
      gatewayMac: '06:01:0a:42:00:01',
      ip6: null,
      gateway6: null,
    },
    attachment: { kind: 'host-tap', tap: 'imp0' },
    ...overrides,
  };
}
