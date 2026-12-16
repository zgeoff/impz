import { expect, test } from 'bun:test';
import type { AccessGrant } from '@impz/api';
import { isGrantCovering } from './is-grant-covering';

test.each<[string, AccessGrant, AccessGrant, boolean]>([
  [
    'all covers all at an equal scope',
    { scope: 'manage', on: 'all' },
    { scope: 'manage', on: 'all' },
    true,
  ],
  [
    'all covers a lower scope on a selector',
    { scope: 'manage', on: 'all' },
    { scope: 'read', on: { projects: ['shop'] } },
    true,
  ],
  ['all covers self', { scope: 'exec', on: 'all' }, { scope: 'exec', on: 'self' }, true],
  [
    'a lower scope never covers a higher one',
    { scope: 'read', on: 'all' },
    { scope: 'exec', on: 'all' },
    false,
  ],
  [
    'a selector never covers all',
    { scope: 'manage', on: { projects: ['shop'] } },
    { scope: 'read', on: 'all' },
    false,
  ],
  [
    'a selector never covers self',
    { scope: 'manage', on: {} },
    { scope: 'read', on: 'self' },
    false,
  ],
  ['self covers self', { scope: 'exec', on: 'self' }, { scope: 'read', on: 'self' }, true],
  [
    'self never covers a selector',
    { scope: 'exec', on: 'self' },
    { scope: 'read', on: { names: ['a'] } },
    false,
  ],
  [
    'an empty selector covers any selector',
    { scope: 'manage', on: {} },
    { scope: 'manage', on: { projects: ['shop'], names: ['dev-*'] } },
    true,
  ],
  [
    'projects cover a subset of projects',
    { scope: 'manage', on: { projects: ['shop', 'blog', '-'] } },
    { scope: 'manage', on: { projects: ['shop', '-'] } },
    true,
  ],
  [
    'projects never cover another project',
    { scope: 'manage', on: { projects: ['shop'] } },
    { scope: 'manage', on: { projects: ['shop', 'blog'] } },
    false,
  ],
  [
    'projects never cover a grant that lists none',
    { scope: 'manage', on: { projects: ['shop'] } },
    { scope: 'manage', on: { names: ['dev-*'] } },
    false,
  ],
  [
    'owners cover a subset of owners',
    {
      scope: 'manage',
      on: {
        owners: [
          { iss: 'host:a', sub: 'token:one' },
          { iss: 'host:a', sub: 'token:two' },
        ],
      },
    },
    { scope: 'manage', on: { owners: [{ iss: 'host:a', sub: 'token:two' }] } },
    true,
  ],
  [
    'owners never cover another owner',
    { scope: 'manage', on: { owners: [{ iss: 'host:a', sub: 'token:one' }] } },
    { scope: 'manage', on: { owners: [{ iss: 'host:a', sub: 'token:two' }] } },
    false,
  ],
  [
    'owners never cover a grant that lists none',
    { scope: 'manage', on: { owners: [{ iss: 'host:a', sub: 'token:one' }] } },
    { scope: 'manage', on: {} },
    false,
  ],
  [
    'labels cover a grant that holds all of them',
    { scope: 'manage', on: { labels: { team: 'web' } } },
    { scope: 'manage', on: { labels: { team: 'web', tier: 'dev' } } },
    true,
  ],
  [
    'labels never cover a grant that lacks one',
    { scope: 'manage', on: { labels: { team: 'web', tier: 'dev' } } },
    { scope: 'manage', on: { labels: { team: 'web' } } },
    false,
  ],
  [
    'labels never cover a grant with another value',
    { scope: 'manage', on: { labels: { team: 'web' } } },
    { scope: 'manage', on: { labels: { team: 'api' } } },
    false,
  ],
  [
    'names cover the same globs as written',
    { scope: 'manage', on: { projects: ['shop'], names: ['dev-*', 'ci-*'] } },
    { scope: 'manage', on: { projects: ['shop'], names: ['dev-*'] } },
    true,
  ],
  [
    'names never cover a glob that a glob only matches',
    { scope: 'manage', on: { projects: ['shop'], names: ['dev-*'] } },
    { scope: 'manage', on: { projects: ['shop'], names: ['dev-a'] } },
    false,
  ],
  [
    'names never cover a grant that lists none',
    { scope: 'manage', on: { projects: ['shop'], names: ['dev-*'] } },
    { scope: 'manage', on: { projects: ['shop'] } },
    false,
  ],
  [
    'names without projects cover names without projects',
    { scope: 'manage', on: { names: ['dev-*'] } },
    { scope: 'manage', on: { names: ['dev-*'] } },
    true,
  ],
  [
    'names without projects cover the no-project dash',
    { scope: 'manage', on: { names: ['dev-*'] } },
    { scope: 'manage', on: { projects: ['-'], names: ['dev-*'] } },
    true,
  ],
  [
    'names without projects never cover a project',
    { scope: 'manage', on: { names: ['dev-*'] } },
    { scope: 'manage', on: { projects: ['shop'], names: ['dev-*'] } },
    false,
  ],
  [
    'names without projects never cover a project beside the dash',
    { scope: 'manage', on: { names: ['dev-*'] } },
    { scope: 'manage', on: { projects: ['-', 'shop'], names: ['dev-*'] } },
    false,
  ],
])('#isGrantCovering %s', (_title, own, minted, covered) => {
  expect(isGrantCovering(own, minted)).toBe(covered);
});
