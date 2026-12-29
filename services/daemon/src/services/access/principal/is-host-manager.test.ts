import { expect, test } from 'bun:test';
import type { AccessGrant } from '@impz/api';
import { buildMockPrincipal } from '../../../test-utils/identity/build-mock-principal';
import { isHostManager } from './is-host-manager';

test.each<{
  title: string;
  grants: AccessGrant[];
  expiresAtMs: number | null;
  expected: boolean;
}>([
  {
    title: 'a principal with manage on every imp',
    grants: [{ scope: 'manage', on: 'all' }],
    expiresAtMs: null,
    expected: true,
  },
  {
    title: 'a principal with manage on only some imps',
    grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
    expiresAtMs: null,
    expected: false,
  },
  {
    title: 'a principal with exec on every imp',
    grants: [{ scope: 'exec', on: 'all' }],
    expiresAtMs: null,
    expected: false,
  },
  {
    title: 'a principal whose credential has expired',
    grants: [{ scope: 'manage', on: 'all' }],
    expiresAtMs: 500,
    expected: false,
  },
])('it answers $expected for $title', (row) => {
  const principal = buildMockPrincipal({ grants: row.grants, expiresAt: row.expiresAtMs });

  expect(isHostManager(principal, 1000)).toBe(row.expected);
});
