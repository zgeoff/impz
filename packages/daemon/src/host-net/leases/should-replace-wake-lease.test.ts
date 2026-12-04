import { expect, test } from 'bun:test';
import { shouldReplaceWakeLease } from './should-replace-wake-lease';

test.each([
  {
    name: 'no lease',
    isOn: true,
    lease: null,
    slot: { guestIp: '10.77.0.6', guestIp6: null },
    expected: false,
  },
  {
    name: 'a lease with the slot’s addresses',
    isOn: true,
    lease: { outsideIp: '10.66.0.6', outsideIp6: 'fd00:1::a42:6' },
    slot: { guestIp: '10.66.0.6', guestIp6: 'fd00:1::a42:6' },
    expected: false,
  },
  {
    name: 'a lease with the IPv4 of a subnet the host left',
    isOn: true,
    lease: { outsideIp: '10.66.0.6', outsideIp6: null },
    slot: { guestIp: '10.77.0.6', guestIp6: null },
    expected: true,
  },
  {
    name: 'a lease with both addresses of a subnet the host left',
    isOn: true,
    lease: { outsideIp: '10.66.0.6', outsideIp6: 'fd00:1::a42:6' },
    slot: { guestIp: '10.77.0.6', guestIp6: 'fd00:1::a4d:6' },
    expected: true,
  },
  {
    name: 'a lease with the slot’s IPv4 and the IPv6 of a prefix the host left',
    isOn: true,
    lease: { outsideIp: '10.66.0.6', outsideIp6: 'fd00:1::a42:6' },
    slot: { guestIp: '10.66.0.6', guestIp6: 'fd00:2::a42:6' },
    expected: true,
  },
  {
    name: 'a lease with the slot’s IPv4 and no IPv6, once the host has a prefix',
    isOn: true,
    lease: { outsideIp: '10.66.0.6', outsideIp6: null },
    slot: { guestIp: '10.66.0.6', guestIp6: 'fd00:2::a42:6' },
    expected: true,
  },
  {
    name: 'a lease with the IPv4 of a subnet the host left, namespaces off',
    isOn: false,
    lease: { outsideIp: '10.66.0.6', outsideIp6: null },
    slot: { guestIp: '10.77.0.6', guestIp6: null },
    expected: false,
  },
] as const)('#shouldReplaceWakeLease answers $expected for $name', (row) => {
  expect(shouldReplaceWakeLease(row.isOn, row.lease, row.slot)).toBe(row.expected);
});
