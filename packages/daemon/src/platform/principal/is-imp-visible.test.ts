import { expect, test } from 'bun:test';
import type { AccessGrant, Scope } from '@impz/api';
import { buildMockImpAttributes } from '../../test-utils/identity/build-mock-imp-attributes';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { isImpVisible } from './is-imp-visible';

test.each<{ title: string; grants: AccessGrant[]; name: string; scope: Scope; expected: boolean }>([
  {
    title: 'an imp the grant names, at read',
    grants: [{ scope: 'read', on: { names: ['dev-*'] } }],
    name: 'dev-a',
    scope: 'read',
    expected: true,
  },
  {
    title: 'an imp the grant does not name',
    grants: [{ scope: 'read', on: { names: ['dev-*'] } }],
    name: 'prod-a',
    scope: 'read',
    expected: false,
  },
  {
    title: 'an imp the grant names, at a scope above the grant',
    grants: [{ scope: 'read', on: { names: ['dev-*'] } }],
    name: 'dev-a',
    scope: 'manage',
    expected: false,
  },
  {
    title: 'any imp, for a grant on all',
    grants: [{ scope: 'manage', on: 'all' }],
    name: 'prod-a',
    scope: 'manage',
    expected: true,
  },
])('#isImpVisible gives $expected for $title', (row) => {
  const principal = buildMockPrincipal({ grants: row.grants });
  const imp = buildMockImpAttributes({ name: row.name });

  expect(isImpVisible(principal, imp, row.scope, 1_000_000)).toBe(row.expected);
});
