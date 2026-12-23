import { expect, test } from 'bun:test';
import { formatServiceLabel } from './format-service-label';

test.each([
  { project: null, name: 'shop', service: 'web', label: 'web--shop' },
  { project: 'demo', name: 'shop', service: 'web', label: 'web--shop--demo' },
  { project: null, name: 'a--b', service: 'web', label: 'web--a--b' },
])('#formatServiceLabel serves $service of $name in project $project at $label', (row) => {
  expect(formatServiceLabel({ project: row.project, name: row.name }, row.service)).toStrictEqual(
    row.label,
  );
});
