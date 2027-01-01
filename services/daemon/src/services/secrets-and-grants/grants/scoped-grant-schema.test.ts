import { expect, test } from 'bun:test';
import { ScopedGrantSchema } from './scoped-grant-schema';

test('it reads the scope as null when the filter holds an unknown limit', () => {
  const grant = ScopedGrantSchema.parse({
    secret: 'app',
    filter: { methods: ['GET'], hours: ['9-17'] },
    scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
    clientId: 'Iv1.fake',
    permissions: null,
    repoPins: null,
  });

  expect(grant).toStrictEqual({
    secret: 'app',
    filter: null,
    scope: null,
    clientId: 'Iv1.fake',
    permissions: null,
    repoPins: null,
  });
});

test.each([{ filter: null }, { filter: { methods: ['GET'] } }])(
  'it keeps the scope beside the filter $filter',
  (row) => {
    const stored = {
      secret: 'app',
      filter: row.filter,
      scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
      clientId: 'Iv1.fake',
      permissions: null,
      repoPins: [{ name: 'octo-org/widgets', id: 7 }],
    };

    const grant: unknown = ScopedGrantSchema.parse(stored);

    expect(grant).toStrictEqual(stored);
  },
);
