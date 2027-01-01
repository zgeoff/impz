import { expect, test } from 'bun:test';
import { FilteredGrantSchema } from './filtered-grant-schema';

test.each([
  { title: 'an unknown limit', filter: { methods: ['GET'], hours: ['9-17'] } },
  { title: 'an unknown limit alone', filter: { hours: ['9-17'] } },
  { title: 'a path of a later form', filter: { paths: ['^/v2/.*$'] } },
  { title: 'no filter', filter: undefined },
])('it reads the filter as null for $title', (row) => {
  const grant = FilteredGrantSchema.parse({ secret: 'gh', filter: row.filter });

  expect(grant).toStrictEqual({ secret: 'gh', filter: null });
});

test('it reads a filter it knows, and passes over another field of the grant', () => {
  const filter = { methods: ['GET'], paths: ['/v2/*'] };
  const grant = FilteredGrantSchema.parse({ secret: 'gh', filter, note: 'later' });

  expect(grant).toStrictEqual({ secret: 'gh', filter });
});
