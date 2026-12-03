import { expect, test } from 'bun:test';
import { buildMockSlotLease } from '../../test-utils/host-net/build-mock-slot-lease';
import { pickGuestNic } from './pick-guest-nic';

test.each([
  {
    name: 'a namespace lease',
    lease: buildMockSlotLease({
      attachment: { kind: 'netns', netns: 'imp-dev-0', tap: 'tap0', hostIf: 'imp0' },
    }),
    expected: { tap: 'tap0', netns: 'imp-dev-0' },
  },
  {
    name: 'a host-tap lease',
    lease: buildMockSlotLease({ attachment: { kind: 'host-tap', tap: 'imp0' } }),
    expected: { tap: 'imp0', netns: null },
  },
  { name: 'no lease', lease: null, expected: { tap: 'imp5', netns: null } },
])('#pickGuestNic returns the NIC of $name', (row) => {
  expect(pickGuestNic(row.lease, 'imp5')).toStrictEqual(row.expected);
});
