import { expect, test } from 'bun:test';
import { pickHighestScope } from './pick-highest-scope';

test.each<{
  title: string;
  grants: Parameters<typeof pickHighestScope>[0];
  expected: 'read' | 'exec' | 'manage' | null;
}>([
  { title: 'no grants', grants: [], expected: null },
  { title: 'one read grant', grants: [{ scope: 'read', on: 'all' }], expected: 'read' },
  {
    title: 'a read grant before a manage grant',
    grants: [
      { scope: 'read', on: 'all' },
      { scope: 'manage', on: { names: ['dev-*'] } },
    ],
    expected: 'manage',
  },
  {
    title: 'a manage grant before a read grant',
    grants: [
      { scope: 'manage', on: { names: ['dev-*'] } },
      { scope: 'read', on: 'all' },
    ],
    expected: 'manage',
  },
  {
    title: 'a manage grant between an exec grant and a read grant',
    grants: [
      { scope: 'exec', on: 'all' },
      { scope: 'manage', on: { names: ['dev-*'] } },
      { scope: 'read', on: 'all' },
    ],
    expected: 'manage',
  },
])('it gives $expected for $title', (row) => {
  expect(pickHighestScope(row.grants)).toBe(row.expected);
});
