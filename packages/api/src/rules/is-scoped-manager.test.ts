import { expect, test } from 'bun:test';
import type { AccessGrant } from '../schemas/access-grant-schema';
import { isScopedManager } from './is-scoped-manager';

test.each<[string, AccessGrant[], boolean]>([
  ['manage on names', [{ scope: 'manage', on: { names: ['dev-*'] } }], true],
  ['manage on a project', [{ scope: 'manage', on: { projects: ['shop'] } }], true],
  ['manage on all', [{ scope: 'manage', on: 'all' }], false],
  ['exec on names', [{ scope: 'exec', on: { names: ['dev-*'] } }], false],
  [
    'manage on a project beside read on all',
    [
      { scope: 'manage', on: { projects: ['shop'] } },
      { scope: 'read', on: 'all' },
    ],
    false,
  ],
])('#isScopedManager decides %s', (_label, grants, expected) => {
  expect(isScopedManager(grants)).toBe(expected);
});
