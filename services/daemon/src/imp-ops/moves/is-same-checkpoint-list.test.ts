import { expect, test } from 'bun:test';
import { isSameCheckpointList } from './is-same-checkpoint-list';

test.each([
  { case: 'two empty lists', first: [], second: [], expected: true },
  { case: 'the same IDs in the same order', first: ['a', 'b'], second: ['a', 'b'], expected: true },
  { case: 'the same IDs in another order', first: ['a', 'b'], second: ['b', 'a'], expected: false },
  { case: 'a list with one more ID', first: ['a'], second: ['a', 'b'], expected: false },
  { case: 'a list with one ID fewer', first: ['a', 'b'], second: ['a'], expected: false },
  { case: 'a list with one ID swapped', first: ['a', 'b'], second: ['a', 'c'], expected: false },
])('it answers $expected for $case', (row) => {
  expect(isSameCheckpointList(row.first, row.second)).toBe(row.expected);
});
