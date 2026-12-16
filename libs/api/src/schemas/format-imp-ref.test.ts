import { expect, test } from 'bun:test';
import { formatImpRef } from './format-imp-ref';
import { parseImpRef } from './parse-imp-ref';

test.each([
  { project: null, name: 'web', text: 'web' },
  { project: 'shop', name: 'pr-142', text: 'shop/pr-142' },
])('#formatImpRef names $text by its project and name', (row) => {
  expect(formatImpRef({ project: row.project, name: row.name })).toBe(row.text);
});

test('#formatImpRef writes a reference that parses back to the same project and name', () => {
  expect(parseImpRef(formatImpRef({ project: 'shop', name: 'pr-142' }))).toStrictEqual({
    kind: 'name',
    project: 'shop',
    name: 'pr-142',
  });
});
