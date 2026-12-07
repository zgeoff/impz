import { expect, test } from 'bun:test';
import { requireProjectImpName } from './require-project-imp-name';

test.each([
  { title: 'a short name', name: 'ab', project: 'shop' },
  { title: 'a name that holds --', name: 'pr--142', project: 'shop' },
])('#requireProjectImpName refuses $title in a project', (row) => {
  expect(() => {
    requireProjectImpName(row.name, row.project);
  }).toThrowWithMessage(Error, /cannot sit in project shop/v);
});

test.each([
  { title: 'a short name with no project', name: 'ab', project: null },
  { title: 'a name that holds -- with no project', name: 'pr--142', project: null },
  { title: 'a plain name in a project', name: 'pr-142', project: 'shop' },
])('#requireProjectImpName accepts $title', (row) => {
  expect(() => {
    requireProjectImpName(row.name, row.project);
  }).not.toThrow();
});
