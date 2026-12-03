import { expect, test } from 'bun:test';
import { buildMockGuestLink } from '../../test-utils/vm/build-mock-guest-link';
import { pickColdBootSetup } from './pick-cold-boot-setup';

test.each([
  {
    name: 'no lease, namespaces on',
    isOn: true,
    lease: null,
    expected: 'setup',
  },
  {
    name: 'an open namespace lease with the boot link',
    isOn: true,
    lease: {
      attachment: { kind: 'netns', netns: 'imp-dev-1', tap: 'tap0', hostIf: 'imp1' },
      state: 'open',
      outsideIp: '10.66.0.6',
      outsideIp6: 'fd00:1::a42:6',
      link: buildMockGuestLink(),
    },
    expected: 'keep',
  },
  {
    name: 'an open namespace lease with the boot link and the outside IPv6 of an old prefix',
    isOn: true,
    lease: {
      attachment: { kind: 'netns', netns: 'imp-dev-1', tap: 'tap0', hostIf: 'imp1' },
      state: 'open',
      outsideIp: '10.66.0.6',
      outsideIp6: 'fd00:2::a42:6',
      link: buildMockGuestLink(),
    },
    expected: 'replace',
  },
  {
    name: 'an open namespace lease with the boot link and the outside addresses of an old IPv4 subnet',
    isOn: true,
    lease: {
      attachment: { kind: 'netns', netns: 'imp-dev-1', tap: 'tap0', hostIf: 'imp1' },
      state: 'open',
      outsideIp: '10.77.0.6',
      outsideIp6: 'fd00:1::a77:6',
      link: buildMockGuestLink(),
    },
    expected: 'keep',
  },
  {
    name: 'a host-tap lease with an old link',
    isOn: true,
    lease: {
      attachment: { kind: 'host-tap', tap: 'imp1' },
      state: 'open',
      outsideIp: '10.66.0.6',
      outsideIp6: 'fd00:1::a42:6',
      link: buildMockGuestLink({ ip: '10.66.0.6/30', gateway: '10.66.0.5' }),
    },
    expected: 'replace',
  },
  {
    name: 'a namespace lease with an old link',
    isOn: true,
    lease: {
      attachment: { kind: 'netns', netns: 'imp-dev-1', tap: 'tap0', hostIf: 'imp1' },
      state: 'open',
      outsideIp: '10.66.0.6',
      outsideIp6: 'fd00:1::a42:6',
      link: buildMockGuestLink({ ip: '10.66.0.6/30', gateway: '10.66.0.5' }),
    },
    expected: 'replace',
  },
  {
    name: 'a retiring namespace lease with the boot link',
    isOn: true,
    lease: {
      attachment: { kind: 'netns', netns: 'imp-dev-1', tap: 'tap0', hostIf: 'imp1' },
      state: 'retiring',
      outsideIp: '10.66.0.6',
      outsideIp6: 'fd00:1::a42:6',
      link: buildMockGuestLink(),
    },
    expected: 'setup',
  },
  {
    name: 'a host-tap lease, namespaces off',
    isOn: false,
    lease: {
      attachment: { kind: 'host-tap', tap: 'imp1' },
      state: 'open',
      outsideIp: '10.66.0.6',
      outsideIp6: 'fd00:1::a42:6',
      link: buildMockGuestLink({ ip: '10.66.0.6/30', gateway: '10.66.0.5' }),
    },
    expected: 'setup',
  },
] as const)('#pickColdBootSetup answers $expected for $name', (row) => {
  expect(
    pickColdBootSetup(row.isOn, row.lease, buildMockGuestLink(), {
      guestIp: '10.66.0.6',
      guestIp6: 'fd00:1::a42:6',
    }),
  ).toBe(row.expected);
});
