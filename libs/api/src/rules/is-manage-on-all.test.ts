import { expect, test } from 'bun:test';
import type { AccessGrant } from '../schemas/access-grant-schema';
import { isManageOnAll } from './is-manage-on-all';

test.each<
  [
    string,
    { scope: 'read' | 'exec' | 'manage'; imps: string[] | null; grants?: AccessGrant[] },
    boolean,
  ]
>([
  [
    'grants with manage on all',
    { scope: 'manage', imps: null, grants: [{ scope: 'manage', on: 'all' }] },
    true,
  ],
  [
    'grants with manage on a project',
    { scope: 'manage', imps: null, grants: [{ scope: 'manage', on: { projects: ['shop'] } }] },
    false,
  ],
  [
    'grants with exec on all',
    { scope: 'exec', imps: null, grants: [{ scope: 'exec', on: 'all' }] },
    false,
  ],
  [
    'grants beat a summary that says manage on all',
    { scope: 'manage', imps: null, grants: [{ scope: 'read', on: 'all' }] },
    false,
  ],
  ['no grants, manage and no patterns', { scope: 'manage', imps: null }, true],
  ['no grants, manage on patterns', { scope: 'manage', imps: ['dev-*'] }, false],
  ['no grants, exec and no patterns', { scope: 'exec', imps: null }, false],
])('#isManageOnAll decides %s as %p', (_label, identity, expected) => {
  expect(isManageOnAll(identity)).toBe(expected);
});
