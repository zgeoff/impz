import { expect, test } from 'bun:test';
import { pickNetnsRefusal } from './pick-netns-refusal';

test.each([
  { name: 'no leases', isNetnsOn: false, leases: [], expected: null },
  {
    name: 'only host taps with it off',
    isNetnsOn: false,
    leases: [{ slot: 4, attachment: { kind: 'host-tap', tap: 'imp4' } }],
    expected: null,
  },
  {
    name: 'a namespace with it on',
    isNetnsOn: true,
    leases: [
      {
        slot: 3,
        attachment: { kind: 'netns', netns: 'imp-dev-3', tap: 'tap0', hostIf: 'imp3' },
      },
    ],
    expected: null,
  },
  {
    name: 'a namespace with it off',
    isNetnsOn: false,
    leases: [
      { slot: 4, attachment: { kind: 'host-tap', tap: 'imp4' } },
      {
        slot: 3,
        attachment: { kind: 'netns', netns: 'imp-dev-3', tap: 'tap0', hostIf: 'imp3' },
      },
    ],
    expected: expect.stringContaining('IMP_GUEST_NETNS'),
  },
] as const)('#pickNetnsRefusal returns $expected for $name', (row) => {
  expect(pickNetnsRefusal(row.isNetnsOn, row.leases)).toStrictEqual(row.expected);
});
