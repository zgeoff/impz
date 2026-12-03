import { expect, test } from 'bun:test';
import { buildMockGuestLink } from '../../test-utils/vm/build-mock-guest-link';
import { pickColdBootSetup } from './pick-cold-boot-setup';

test.each([
  {
    name: 'no lease, namespaces on',
    isOn: true,
    lease: null,
    slot: { guestIp: '10.66.0.6', guestIp6: 'fd00:1::a42:6' },
    expected: 'setup',
  },
  {
    name: 'no lease, namespaces off',
    isOn: false,
    lease: null,
    slot: { guestIp: '10.66.0.6', guestIp6: null },
    expected: 'setup',
  },
  {
    name: 'an open namespace lease with the boot link and the slot’s addresses',
    isOn: true,
    lease: {
      attachment: { kind: 'netns', netns: 'imp-dev-1', tap: 'tap0', hostIf: 'imp1' },
      state: 'open',
      outsideIp: '10.66.0.6',
      outsideIp6: 'fd00:1::a42:6',
      link: buildMockGuestLink(),
    },
    slot: { guestIp: '10.66.0.6', guestIp6: 'fd00:1::a42:6' },
    expected: 'keep',
  },
  {
    name: 'an open namespace lease with the boot link and the IPv6 of a prefix the host left',
    isOn: true,
    lease: {
      attachment: { kind: 'netns', netns: 'imp-dev-1', tap: 'tap0', hostIf: 'imp1' },
      state: 'open',
      outsideIp: '10.66.0.6',
      outsideIp6: 'fd00:2::a42:6',
      link: buildMockGuestLink(),
    },
    slot: { guestIp: '10.66.0.6', guestIp6: 'fd00:1::a42:6' },
    expected: 'replace',
  },
  {
    name: 'an open namespace lease with the boot link and the IPv4 of a subnet the host left, with no IPv6',
    isOn: true,
    lease: {
      attachment: { kind: 'netns', netns: 'imp-dev-1', tap: 'tap0', hostIf: 'imp1' },
      state: 'open',
      outsideIp: '10.66.0.6',
      outsideIp6: null,
      link: buildMockGuestLink(),
    },
    slot: { guestIp: '10.77.0.6', guestIp6: null },
    expected: 'replace',
  },
  {
    name: 'an open namespace lease with the boot link and both addresses of a subnet the host left',
    isOn: true,
    lease: {
      attachment: { kind: 'netns', netns: 'imp-dev-1', tap: 'tap0', hostIf: 'imp1' },
      state: 'open',
      outsideIp: '10.66.0.6',
      outsideIp6: 'fd00:1::a42:6',
      link: buildMockGuestLink(),
    },
    slot: { guestIp: '10.77.0.6', guestIp6: 'fd00:1::a4d:6' },
    expected: 'replace',
  },
  {
    name: 'a namespace lease with another link and the slot’s addresses',
    isOn: true,
    lease: {
      attachment: { kind: 'netns', netns: 'imp-dev-1', tap: 'tap0', hostIf: 'imp1' },
      state: 'open',
      outsideIp: '10.66.0.6',
      outsideIp6: 'fd00:1::a42:6',
      link: buildMockGuestLink({ ip: '10.66.0.6/30', gateway: '10.66.0.5' }),
    },
    slot: { guestIp: '10.66.0.6', guestIp6: 'fd00:1::a42:6' },
    expected: 'replace',
  },
  {
    name: 'a host-tap lease with the slot’s addresses, namespaces on',
    isOn: true,
    lease: {
      attachment: { kind: 'host-tap', tap: 'imp1' },
      state: 'open',
      outsideIp: '10.66.0.6',
      outsideIp6: 'fd00:1::a42:6',
      link: buildMockGuestLink({ ip: '10.66.0.6/30', gateway: '10.66.0.5' }),
    },
    slot: { guestIp: '10.66.0.6', guestIp6: 'fd00:1::a42:6' },
    expected: 'replace',
  },
  {
    name: 'a retiring namespace lease with the boot link and the slot’s addresses',
    isOn: true,
    lease: {
      attachment: { kind: 'netns', netns: 'imp-dev-1', tap: 'tap0', hostIf: 'imp1' },
      state: 'retiring',
      outsideIp: '10.66.0.6',
      outsideIp6: 'fd00:1::a42:6',
      link: buildMockGuestLink(),
    },
    slot: { guestIp: '10.66.0.6', guestIp6: 'fd00:1::a42:6' },
    expected: 'setup',
  },
  {
    name: 'a host-tap lease with the slot’s addresses, namespaces off',
    isOn: false,
    lease: {
      attachment: { kind: 'host-tap', tap: 'imp1' },
      state: 'open',
      outsideIp: '10.66.0.6',
      outsideIp6: null,
      link: buildMockGuestLink({ ip: '10.66.0.6/30', gateway: '10.66.0.5' }),
    },
    slot: { guestIp: '10.66.0.6', guestIp6: null },
    expected: 'setup',
  },
  {
    name: 'a host-tap lease with the IPv4 of a subnet the host left, namespaces off',
    isOn: false,
    lease: {
      attachment: { kind: 'host-tap', tap: 'imp1' },
      state: 'open',
      outsideIp: '10.66.0.6',
      outsideIp6: null,
      link: buildMockGuestLink({ ip: '10.66.0.6/30', gateway: '10.66.0.5' }),
    },
    slot: { guestIp: '10.77.0.6', guestIp6: null },
    expected: 'replace',
  },
  {
    name: 'a host-tap lease with an IPv6 address the host no longer gives, namespaces off',
    isOn: false,
    lease: {
      attachment: { kind: 'host-tap', tap: 'imp1' },
      state: 'open',
      outsideIp: '10.66.0.6',
      outsideIp6: 'fd00:1::a42:6',
      link: buildMockGuestLink({ ip: '10.66.0.6/30', gateway: '10.66.0.5' }),
    },
    slot: { guestIp: '10.66.0.6', guestIp6: null },
    expected: 'replace',
  },
] as const)('#pickColdBootSetup answers $expected for $name', (row) => {
  expect(pickColdBootSetup(row.isOn, row.lease, buildMockGuestLink(), row.slot)).toBe(row.expected);
});
