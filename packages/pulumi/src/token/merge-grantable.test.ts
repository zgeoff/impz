import { expect, test } from 'bun:test';
import { STALE_GENERATION, mergeGrantable } from './merge-grantable';

test('it keeps the generation of state for a name that impd still lists, in state order', () => {
  const merged = mergeGrantable(
    [
      { name: 'relay-key', generation: 'g1' },
      { name: 'build-key', generation: null },
    ],
    ['build-key', 'relay-key'],
    [],
    new Map(),
  );

  expect(merged).toStrictEqual([
    { name: 'relay-key', generation: 'g1' },
    { name: 'build-key', generation: null },
  ]);
});

test('it drops a name that impd no longer lists and adds one it lists new', () => {
  const merged = mergeGrantable(
    [{ name: 'relay-key', generation: 'g1' }],
    ['build-key'],
    [],
    new Map(),
  );

  expect(merged).toStrictEqual([{ name: 'build-key', generation: null }]);
});

test('it gives a stale name a generation that no real one equals', () => {
  const merged = mergeGrantable(
    [{ name: 'relay-key', generation: 'g1' }],
    ['relay-key'],
    ['relay-key'],
    new Map(),
  );

  expect(merged).toStrictEqual([{ name: 'relay-key', generation: STALE_GENERATION }]);
});

test('it gives a name that state lacks the current generation of its secret', () => {
  const merged = mergeGrantable([], ['relay-key'], [], new Map([['relay-key', 'g7']]));

  expect(merged).toStrictEqual([{ name: 'relay-key', generation: 'g7' }]);
});
