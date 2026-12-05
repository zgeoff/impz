import { expect, test } from 'bun:test';
import { toImpOwner } from './to-imp-owner';

test.each([
  {
    title: 'its ID as owner of an imp a principal that can own creates',
    canOwn: true,
    owner: { iss: 'host:h1', sub: 'tailnet:runner' },
  },
  { title: 'no owner to an imp a principal that cannot own creates', canOwn: false, owner: null },
])('it gives $title', (row) => {
  const owner = toImpOwner({ id: { iss: 'host:h1', sub: 'tailnet:runner' }, canOwn: row.canOwn });

  expect(owner).toStrictEqual(row.owner);
});
