import { expect, test } from 'bun:test';
import type { AccessGrant, Scope } from '@impz/api';
import { hasAllGrant } from './has-all-grant';

test.each<{ title: string; grants: AccessGrant[]; scope: Scope; expected: boolean }>([
  {
    title: 'an all grant at the scope',
    grants: [{ scope: 'manage', on: 'all' }],
    scope: 'manage',
    expected: true,
  },
  {
    title: 'an all grant above the scope',
    grants: [{ scope: 'manage', on: 'all' }],
    scope: 'exec',
    expected: true,
  },
  {
    title: 'an all grant below the scope',
    grants: [{ scope: 'exec', on: 'all' }],
    scope: 'manage',
    expected: false,
  },
  {
    title: 'a names grant at the scope',
    grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
    scope: 'manage',
    expected: false,
  },
  { title: 'no grants', grants: [], scope: 'read', expected: false },
])('#hasAllGrant answers $expected for $title', (row) => {
  expect(hasAllGrant({ grants: row.grants }, row.scope)).toBe(row.expected);
});
