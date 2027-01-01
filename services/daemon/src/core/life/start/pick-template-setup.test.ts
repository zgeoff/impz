import { expect, test } from 'bun:test';
import { buildMockGuestLink } from '../../../test-utils/vm/build-mock-guest-link';
import { pickTemplateSetup } from './pick-template-setup';

test.each([
  {
    name: 'no lease',
    lease: null,
    expected: 'setup',
  },
  {
    name: 'a claiming namespace lease with the link',
    lease: {
      attachment: { kind: 'netns', netns: 'imp-dev-1', tap: 'tap0', hostIf: 'imp1' },
      state: 'claiming',
      outsideIp: '10.66.0.6',
      outsideIp6: 'fd00:1::a42:6',
      link: buildMockGuestLink(),
    },
    expected: 'close',
  },
  {
    name: 'an open namespace lease with the link',
    lease: {
      attachment: { kind: 'netns', netns: 'imp-dev-1', tap: 'tap0', hostIf: 'imp1' },
      state: 'open',
      outsideIp: '10.66.0.6',
      outsideIp6: 'fd00:1::a42:6',
      link: buildMockGuestLink(),
    },
    expected: 'close',
  },
  {
    name: 'a retiring namespace lease with the link',
    lease: {
      attachment: { kind: 'netns', netns: 'imp-dev-1', tap: 'tap0', hostIf: 'imp1' },
      state: 'retiring',
      outsideIp: '10.66.0.6',
      outsideIp6: 'fd00:1::a42:6',
      link: buildMockGuestLink(),
    },
    expected: 'replace',
  },
  {
    name: 'a claiming lease on another link',
    lease: {
      attachment: { kind: 'netns', netns: 'imp-dev-1', tap: 'tap0', hostIf: 'imp1' },
      state: 'claiming',
      outsideIp: '10.66.0.6',
      outsideIp6: 'fd00:1::a42:6',
      link: buildMockGuestLink({ mac: '06:00:00:00:00:99' }),
    },
    expected: 'replace',
  },
  {
    name: 'a claiming lease on the host tap',
    lease: {
      attachment: { kind: 'host-tap', tap: 'tap0' },
      state: 'claiming',
      outsideIp: '10.66.0.6',
      outsideIp6: 'fd00:1::a42:6',
      link: buildMockGuestLink(),
    },
    expected: 'replace',
  },
  {
    name: 'a claiming lease of a subnet the host left',
    lease: {
      attachment: { kind: 'netns', netns: 'imp-dev-1', tap: 'tap0', hostIf: 'imp1' },
      state: 'claiming',
      outsideIp: '10.55.0.6',
      outsideIp6: 'fd00:1::a42:6',
      link: buildMockGuestLink(),
    },
    expected: 'replace',
  },
  {
    name: 'a claiming lease of an IPv6 prefix the host left',
    lease: {
      attachment: { kind: 'netns', netns: 'imp-dev-1', tap: 'tap0', hostIf: 'imp1' },
      state: 'claiming',
      outsideIp: '10.66.0.6',
      outsideIp6: 'fd00:2::a42:6',
      link: buildMockGuestLink(),
    },
    expected: 'replace',
  },
] as const)('#pickTemplateSetup answers $expected for $name', (row) => {
  const slot = { guestIp: '10.66.0.6', guestIp6: 'fd00:1::a42:6' };

  expect(pickTemplateSetup(row.lease, buildMockGuestLink(), slot)).toBe(row.expected);
});
