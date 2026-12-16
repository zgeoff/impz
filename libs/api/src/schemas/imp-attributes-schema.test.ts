import { expect, test } from 'bun:test';
import { ImpAttributesSchema } from './imp-attributes-schema';

test.each([
  {
    title: 'a name with a double hyphen in no project',
    name: 'a--b',
    project: null,
    success: true,
  },
  {
    title: 'a name with a double hyphen in a project',
    name: 'a--b',
    project: 'green',
    success: false,
  },
  { title: 'a two-character name in a project', name: 'ab', project: 'green', success: false },
  { title: 'a two-character name in no project', name: 'ab', project: null, success: true },
  { title: 'a plain name in a project', name: 'pr-142', project: 'green', success: true },
])('#ImpAttributesSchema parses $title with success $success', (row) => {
  const attributes = { id: 'imp-1', name: row.name, project: row.project, owner: null, labels: {} };

  expect(ImpAttributesSchema.safeParse(attributes).success).toBe(row.success);
});
