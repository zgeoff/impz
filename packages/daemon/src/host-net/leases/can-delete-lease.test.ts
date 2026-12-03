import { expect, test } from 'bun:test';
import { canDeleteLease } from './can-delete-lease';

test.each([
  { name: 'with no drains', outcomes: [], expected: true },
  {
    name: 'once every drain is done',
    outcomes: [
      { name: 'egress', status: 'done' },
      { name: 'broker', status: 'done' },
    ],
    expected: true,
  },
  {
    name: 'never after a failed drain',
    outcomes: [
      { name: 'egress', status: 'done' },
      { name: 'broker', status: 'failed' },
    ],
    expected: false,
  },
  {
    name: 'never after a drain that timed out',
    outcomes: [{ name: 'conntrack', status: 'timed-out' }],
    expected: false,
  },
] as const)('#canDeleteLease $name', (row) => {
  expect(canDeleteLease(row.outcomes)).toBe(row.expected);
});
