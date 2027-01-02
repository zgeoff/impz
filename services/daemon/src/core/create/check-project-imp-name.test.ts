import { expect, test } from 'bun:test';
import { checkProjectImpName } from './check-project-imp-name';

test.each([
  { title: 'a short name', name: 'ab', ref: 'shop/ab' },
  { title: 'a name that holds --', name: 'pr--142', ref: 'shop/pr--142' },
])('#checkProjectImpName refuses $title in a project', (row) => {
  expect(checkProjectImpName(row.name, 'shop')).toStrictEqual({
    kind: 'refused',
    code: 'BAD_REQUEST',
    message: `imp name ${row.name} cannot sit in project shop: a name in a project is 3 or more characters with no --; ${row.ref} is not a valid reference`,
  });
});

test.each([
  { title: 'a short name with no project', name: 'ab', project: null },
  { title: 'a name that holds -- with no project', name: 'pr--142', project: null },
  { title: 'a plain name in a project', name: 'pr-142', project: 'shop' },
])('#checkProjectImpName accepts $title', (row) => {
  expect(checkProjectImpName(row.name, row.project)).toBeNull();
});
