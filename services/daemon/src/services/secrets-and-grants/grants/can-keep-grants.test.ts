import { expect, test } from 'bun:test';
import type { GrantFilter } from '@impz/api';
import { canKeepGrants } from './can-keep-grants';

test.each([
  {
    name: 'joint coverage of all suffixes',
    offered: { paths: ['/a/**'] },
    current: { paths: ['/a', '/a/*/**', '/a//**'] },
    expected: true,
  },
  {
    name: 'missing empty suffix segment',
    offered: { paths: ['/a/**'] },
    current: { paths: ['/a', '/a/*/**'] },
    expected: false,
  },
  {
    name: 'missing prefix',
    offered: { paths: ['/a/**'] },
    current: { paths: ['/a/*/**', '/a//**'] },
    expected: false,
  },
  {
    name: 'limited suffix',
    offered: { paths: ['/a/**'] },
    current: { paths: ['/a', '/a/*', '/a//**'] },
    expected: false,
  },

  {
    name: 'same rights in another order',
    offered: { methods: ['GET', 'HEAD'], paths: ['/a', '/b'] },
    current: { methods: ['HEAD', 'GET'], paths: ['/b', '/a'] },
    expected: true,
  },
  {
    name: 'dropped method',
    offered: { methods: ['GET', 'HEAD'] },
    current: { methods: ['GET'] },
    expected: false,
  },
  {
    name: 'new method restriction',
    offered: { paths: ['/a'] },
    current: { methods: ['GET'] },
    expected: false,
  },
  {
    name: 'new path restriction',
    offered: { methods: ['GET'] },
    current: { paths: ['/**'] },
    expected: false,
  },
  {
    name: 'dropped path',
    offered: { paths: ['/a', '/b'] },
    current: { paths: ['/a'] },
    expected: false,
  },
  {
    name: 'single segment widened',
    offered: { paths: ['/a/*'] },
    current: { paths: ['/a/**'] },
    expected: true,
  },
  {
    name: 'single segment narrowed',
    offered: { paths: ['/a/*'] },
    current: { paths: ['/a/b'] },
    expected: false,
  },
  {
    name: 'rest narrowed',
    offered: { paths: ['/a/**'] },
    current: { paths: ['/a/*'] },
    expected: false,
  },
  {
    name: 'wildcard cannot match empty segment',
    offered: { paths: ['/a/'] },
    current: { paths: ['/a/*'] },
    expected: false,
  },
  {
    name: 'wider prefix and methods',
    offered: { methods: ['GET'], paths: ['/a/b/**'] },
    current: { methods: ['HEAD', 'GET'], paths: ['/*/**'] },
    expected: true,
  },
  {
    name: 'rest covers its prefix',
    offered: { paths: ['/a'] },
    current: { paths: ['/a/**'] },
    expected: true,
  },
  { name: 'filter lifted', offered: { methods: ['GET'] }, current: null, expected: true },
])('it checks a filtered offer with $name', (row) => {
  const current: GrantFilter | null = row.current;

  const live =
    current === null
      ? { grants: ['registry'], filteredGrants: [], scopedGrants: [] }
      : {
          grants: [],
          filteredGrants: [{ secret: 'registry', filter: current }],
          scopedGrants: [],
        };

  expect(
    canKeepGrants(
      {
        grants: [],
        filteredGrants: [{ secret: 'registry', filter: row.offered }],
        scopedGrants: [],
      },
      live,
    ),
  ).toBe(row.expected);
});

test('it keeps no filtered offer against a limit that this host can not read', () => {
  const unreadable = {
    grants: [],
    filteredGrants: [{ secret: 'registry', filter: null }],
    scopedGrants: [],
  };

  expect(canKeepGrants(unreadable, unreadable)).toBe(false);
});

test.each([
  { name: 'wider repositories', repositories: ['alpha', 'Beta'], expected: true },
  { name: 'another repository', repositories: ['beta'], expected: false },
  { name: 'all repositories', repositories: 'all' as const, expected: true },
  { name: 'a different owner', repositories: ['alpha'], owner: 'other', expected: false },
  { name: 'a changed binding', repositories: ['alpha'], clientId: 'other', expected: false },
  {
    name: 'different permissions',
    repositories: ['alpha'],
    permissions: { contents: 'write' as const },
    expected: false,
  },
  {
    name: 'a mixed-case offered pin',
    repositories: ['alpha'],
    pinName: 'Team/Alpha',
    expected: false,
  },
  { name: 'a changed pin', repositories: ['alpha'], id: 89, expected: false },
  { name: 'a new filter', repositories: ['alpha'], filter: { methods: ['GET'] }, expected: false },
])('it checks an app offer against $name', (row) => {
  const granted = {
    secret: 'app',
    filter: null,
    scope: { kind: 'github-app' as const, owner: 'Team', repositories: ['Alpha'] },
    clientId: 'catalog',
    permissions: { contents: 'read' },
    repoPins: [{ name: row.pinName ?? 'team/alpha', id: 33 }],
  };

  expect(
    canKeepGrants(
      { grants: [], filteredGrants: [], scopedGrants: [granted] },
      {
        grants: [],
        filteredGrants: [],
        scopedGrants: [
          {
            secret: 'app',
            filter: row.filter ?? null,
            scope: {
              kind: 'github-app',
              owner: row.owner ?? 'team',
              repositories: row.repositories,
            },
            clientId: row.clientId ?? 'catalog',
            permissions: row.permissions ?? { contents: 'read' },
            repoPins: [{ name: 'team/alpha', id: row.id ?? 33 }],
          },
        ],
      },
    ),
  ).toBe(row.expected);
});
