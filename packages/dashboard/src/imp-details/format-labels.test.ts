import { expect, test } from 'bun:test';
import { formatLabels } from './format-labels';

test.each([
  { title: 'no labels', labels: {}, text: '' },
  { title: 'one label', labels: { tier: 'web' }, text: 'tier=web' },
  { title: 'two labels', labels: { tier: 'web', env: 'dev' }, text: 'tier=web env=dev' },
])('#formatLabels shows $title as $text', (row) => {
  expect(formatLabels(row.labels)).toBe(row.text);
});
