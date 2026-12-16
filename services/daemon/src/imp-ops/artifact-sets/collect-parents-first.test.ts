import { expect, test } from 'bun:test';
import { collectParentsFirst } from './collect-parents-first';

test('it orders each artifact after its parent', () => {
  const ordered = collectParentsFirst([
    { id: 'c', parentId: 'b' },
    { id: 'a', parentId: null },
    { id: 'b', parentId: 'a' },
  ]);

  expect(ordered.map((item) => item.id)).toStrictEqual(['a', 'b', 'c']);
});

test('it keeps an artifact whose parent is outside the list', () => {
  const ordered = collectParentsFirst([{ id: 'child', parentId: 'elsewhere' }]);

  expect(ordered).toStrictEqual([{ id: 'child', parentId: 'elsewhere' }]);
});
