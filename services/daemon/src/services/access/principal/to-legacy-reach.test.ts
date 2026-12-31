import { expect, test } from 'bun:test';
import type { AccessGrant } from '@impz/api';
import { toLegacyReach } from './to-legacy-reach';

test.each<{ title: string; grants: AccessGrant[]; expected: ReturnType<typeof toLegacyReach> }>([
  {
    title: 'one grant on every imp',
    grants: [{ scope: 'manage', on: 'all' }],
    expected: { scope: 'manage', imps: null },
  },
  {
    title: 'one grant on some names',
    grants: [{ scope: 'exec', on: { names: ['dev-*', 'ci'] } }],
    expected: { scope: 'exec', imps: ['dev-*', 'ci'] },
  },
  {
    title: 'the highest scope of several grants',
    grants: [
      { scope: 'read', on: { names: ['a'] } },
      { scope: 'manage', on: { names: ['b'] } },
    ],
    expected: { scope: 'manage', imps: ['a', 'b'] },
  },
  {
    title: 'a grant on every imp beside one on some',
    grants: [
      { scope: 'read', on: 'all' },
      { scope: 'exec', on: { names: ['b'] } },
    ],
    expected: { scope: 'exec', imps: null },
  },
])('#toLegacyReach reads $title', (row) => {
  expect(toLegacyReach({ grants: row.grants })).toStrictEqual(row.expected);
});

test('#toLegacyReach refuses a principal with no grants', () => {
  expect(() => toLegacyReach({ grants: [] })).toThrow();
});
