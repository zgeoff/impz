import { expect, test } from 'bun:test';
import { requireApplied } from './require-applied';

test('it lets a change that was applied through', () => {
  expect(() => {
    requireApplied({ kind: 'applied' });
  }).not.toThrow();
});

test('it throws the reason of a refused change', () => {
  expect(() => {
    requireApplied({ kind: 'refused', reason: 'nft exited 1: table busy' });
  }).toThrowWithMessage(Error, 'nft exited 1: table busy');
});

test('it counts a change with no answer as one that failed', () => {
  expect(() => {
    requireApplied({ kind: 'unknown' });
  }).toThrowWithMessage(Error, /may be in force or not/v);
});
