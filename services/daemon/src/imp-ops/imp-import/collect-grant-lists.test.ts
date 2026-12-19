import { expect, test } from 'bun:test';
import { collectGrantLists } from './collect-grant-lists';

test('#collectGrantLists keeps a scoped grant out of the plain and the filtered lists', () => {
  const lists = collectGrantLists([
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
  ]);

  expect(lists).toStrictEqual({
    grants: ['npm'],
    filteredGrants: [{ secret: 'gh', filter: { methods: ['GET'] } }],
  });
});
