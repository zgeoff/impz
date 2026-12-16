import { expect, test } from 'bun:test';
import { formatPage } from './format-page';

test('it shows the next cursor only while rows remain', () => {
  const rows = Array.from({ length: 21 }, (_, index) => String(index + 1));

  expect(formatPage(rows, undefined, (row) => row)).toBe(
    `${rows.slice(0, 20).join('\n')}\nShowing 1–20 of 21. Pass cursor "p2" for more.`,
  );

  expect(formatPage(rows, 'p2', (row) => row)).toBe('21');
});
