import { expect, test } from 'bun:test';
import { formatAskedImp } from './format-asked-imp';

test('it calls an imp what the caller called it', () => {
  const text = formatAskedImp({ id: 'imp-1', reference: 'web' }, { name: 'dev', project: 'shop' });

  expect(text).toBe('web');
});

test.each([
  { project: null, text: 'dev' },
  { project: 'shop', text: 'shop/dev' },
])('it calls an imp $text when the caller gave no name', (row) => {
  expect(formatAskedImp({ id: 'imp-1' }, { name: 'dev', project: row.project })).toBe(row.text);
});

test('it calls an imp that is gone by its ID when the caller gave no name', () => {
  expect(formatAskedImp({ id: 'imp-1' }, undefined)).toBe('imp-1');
});
