import { expect, test } from 'bun:test';
import { collectGrantLists } from './collect-grant-lists';

test('#collectGrantLists keeps a scoped grant out of the plain and the filtered lists', () => {
  const lists = collectGrantLists(
    [
      {
        secret: 'app',
        filter: null,
        scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
      },
      {
        secret: 'app-read',
        filter: { methods: ['GET'] },
        scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
      },
      { secret: 'gh', filter: { methods: ['GET'] }, scope: null },
      { secret: 'npm', filter: null, scope: null },
    ],
    new Set(['app', 'app-read']),
  );

  expect(lists).toStrictEqual({
    grants: ['npm'],
    filteredGrants: [{ secret: 'gh', filter: { methods: ['GET'] } }],
  });
});

test('#collectGrantLists keeps a github-app grant with no scope out of both lists, so a same-named secret of another kind never takes it', () => {
  const lists = collectGrantLists(
    [
      { secret: 'app', filter: null, scope: null },
      { secret: 'app-read', filter: { methods: ['GET'] }, scope: null },
      { secret: 'npm', filter: null, scope: null },
    ],
    new Set(['app', 'app-read']),
  );

  expect(lists).toStrictEqual({ grants: ['npm'], filteredGrants: [] });
});
