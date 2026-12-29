import { expect, test } from 'bun:test';
import { pickTaskPriority } from './pick-task-priority';

test.each([
  { isBackground: true, expected: 'background' },
  { isBackground: false, expected: 'foreground' },
] as const)('it queues a request with isBackground $isBackground in the $expected', (row) => {
  expect(
    pickTaskPriority({
      vmId: 'v_a',
      id: 'a',
      name: 'a',
      reserveMib: 64,
      memoryMib: 128,
      isBackground: row.isBackground,
    }),
  ).toBe(row.expected);
});
