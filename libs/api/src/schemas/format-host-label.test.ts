import { expect, test } from 'bun:test';
import { formatHostLabel } from './format-host-label';

test.each([
  { project: null, name: 'web', label: 'web' },
  { project: 'shop', name: 'pr-142', label: 'pr-142--shop' },
  { project: null, name: 'pr--shop', label: 'pr--shop' },
  { project: 'shop', name: 'pr', label: 'pr--shop' },
])('#formatHostLabel serves $name in project $project at $label', (row) => {
  expect(formatHostLabel({ project: row.project, name: row.name })).toBe(row.label);
});
