import { expect, test } from 'bun:test';
import type { AccessGrant, Scope } from '@impz/api';
import { toLegacyGrants } from './to-legacy-grants';

test.each<[Scope, readonly string[] | null, AccessGrant[]]>([
  ['read', null, [{ scope: 'read', on: 'all' }]],
  ['manage', null, [{ scope: 'manage', on: 'all' }]],
  ['exec', ['dev-*'], [{ scope: 'exec', on: { names: ['dev-*'] } }]],
  ['read', ['a', 'b-*'], [{ scope: 'read', on: { names: ['a', 'b-*'] } }]],
  ['read', [], [{ scope: 'read', on: { names: [] } }]],
])('#toLegacyGrants turns scope %s and patterns %j into one grant', (scope, imps, grants) => {
  expect(toLegacyGrants({ scope, imps })).toStrictEqual(grants);
});
