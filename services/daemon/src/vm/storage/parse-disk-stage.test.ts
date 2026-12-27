import { expect, test } from 'bun:test';
import { parseDiskStage } from './parse-disk-stage';

test.each([
  ['op-01934910-0fed-7ed6-93e8-adf6858daa73', 'open'],
  ['old-01934910-0fed-7ed6-93e8-adf6858daa73', 'open'],
  ['op-01934910-0fed-7ed6-93e8-adf6858daa74', 'replacement'],
  ['old-01934910-0fed-7ed6-93e8-adf6858daa74', 'old'],
  ['op-01934910-0fed-7ed6-93e8-adf6858daa73-more', null],
  ['restore-01934910-0fed-7ed6-93e8-adf6858daa73', null],
  ['old-future-id', 'open'],
  ['op-future-id', 'open'],
  ['old-incomplete', null],
  ['op-', null],
] as const)('it classifies %s as %s', (name, expected) => {
  const open = new Set(['01934910-0fed-7ed6-93e8-adf6858daa73', 'future-id']);

  expect(parseDiskStage(name, open)).toBe(expected);
});
