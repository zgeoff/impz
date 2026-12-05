import { expect, test } from 'bun:test';
import { pickLeastUsedKeys } from './pick-least-used-keys';

test.each([
  {
    name: 'picks nothing under the limit',
    templates: [{ key: 'a', lastUsedMs: 1 }],
    expected: [],
  },
  {
    name: 'picks the least used past the limit',
    templates: [
      { key: 'a', lastUsedMs: 5 },
      { key: 'b', lastUsedMs: 1 },
      { key: 'c', lastUsedMs: 3 },
    ],
    expected: ['b'],
  },
  {
    name: 'never picks the template to keep, however old',
    templates: [
      { key: 'keep', lastUsedMs: 0 },
      { key: 'b', lastUsedMs: 4 },
      { key: 'c', lastUsedMs: 3 },
      { key: 'd', lastUsedMs: 5 },
    ],
    expected: ['c'],
  },
])('#pickLeastUsedKeys $name', (row) => {
  expect(pickLeastUsedKeys(row.templates, 'keep', 3)).toStrictEqual([...row.expected]);
});
