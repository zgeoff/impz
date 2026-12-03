import { expect, test } from 'bun:test';
import { shouldSetUpSlot } from './should-set-up-slot';

test.each([
  {
    name: 'a namespace lease, namespaces on',
    isOn: true,
    attachment: { kind: 'netns', netns: 'imp-dev-1', tap: 'tap0', hostIf: 'imp1' },
    expected: false,
  },
  {
    name: 'a host-tap lease, namespaces on',
    isOn: true,
    attachment: { kind: 'host-tap', tap: 'imp1' },
    expected: true,
  },
  {
    name: 'a host-tap lease, namespaces off',
    isOn: false,
    attachment: { kind: 'host-tap', tap: 'imp1' },
    expected: true,
  },
  {
    name: 'a namespace lease, namespaces off',
    isOn: false,
    attachment: { kind: 'netns', netns: 'imp-dev-1', tap: 'tap0', hostIf: 'imp1' },
    expected: true,
  },
] as const)('#shouldSetUpSlot answers $expected for $name', (row) => {
  expect(shouldSetUpSlot(row.isOn, { attachment: row.attachment, state: 'open' })).toBe(
    row.expected,
  );
});

test('#shouldSetUpSlot answers true for a slot with no lease', () => {
  expect(shouldSetUpSlot(true, null)).toBe(true);
});
