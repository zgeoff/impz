import { expect, test } from 'bun:test';
import { buildMockSlotLease } from './build-mock-slot-lease';
import { createStubGuestNetwork } from './create-stub-guest-network';

test('it finds the open lease of a slot by slot, address and leaseId', () => {
  const stub = createStubGuestNetwork();
  const lease = stub.network.findLease({ slot: 1 });

  expect(lease).toStrictEqual({
    slot: 1,
    impId: 'imp-1',
    leaseId: 'lease-1-0',
    state: 'open',
    outsideIp: '10.66.0.6',
    outsideIp6: 'fd00:1::a42:6',
    link: buildMockSlotLease().link,
    attachment: { kind: 'host-tap', tap: 'imp0' },
  });

  expect(stub.network.findLease({ outsideIp: '10.66.0.6' })).toStrictEqual(lease);
  expect(stub.network.findLease({ outsideIp: 'fd00:1::a42:6' })).toStrictEqual(lease);
  expect(stub.network.findLease({ leaseId: 'lease-1-0' })).toStrictEqual(lease);
});

test('it finds no lease of a slot that retired', () => {
  const stub = createStubGuestNetwork();

  stub.retireLease(1);

  expect(stub.network.findLease({ leaseId: 'lease-1-0' })).toBeNull();
});

test('it gives a replaced slot a new leaseId, and none for the old one', () => {
  const stub = createStubGuestNetwork();

  stub.replaceLease(1, 'imp-other');

  expect(stub.network.findLease({ leaseId: 'lease-1-0' })).toBeNull();

  expect(stub.attribution.attributeDatagram({ address: '10.66.0.6', port: 1 })).toStrictEqual({
    ...buildMockSlotLease(),
    slot: 1,
    impId: 'imp-other',
    leaseId: 'lease-1-1',
    outsideIp: '10.66.0.6',
    outsideIp6: 'fd00:1::a42:6',
  });
});

test('it finds no lease for an address outside the subnet', () => {
  const stub = createStubGuestNetwork();

  expect(stub.network.findLease({ outsideIp: '192.168.0.2' })).toBeNull();
});

test('it finds no lease for an IPv6 address outside the prefix', () => {
  const stub = createStubGuestNetwork();

  expect(stub.network.findLease({ outsideIp: 'fd00:2::a42:6' })).toBeNull();
});
