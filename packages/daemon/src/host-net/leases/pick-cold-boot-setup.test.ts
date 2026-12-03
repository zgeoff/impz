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
      link: buildMockGuestLink({ ip: '10.66.0.6/30', gateway: '10.66.0.5' }),
    },
    expected: 'setup',
  },
] as const)('#pickColdBootSetup answers $expected for $name', (row) => {
  expect(pickColdBootSetup(row.isOn, row.lease, buildMockGuestLink())).toBe(row.expected);
});
