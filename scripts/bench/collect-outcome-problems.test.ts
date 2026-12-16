import { expect, test } from 'bun:test';
import { collectOutcomeProblems } from './collect-outcome-problems';

test.each([
  ['a push that exited 1', { part: 'mem', exitCode: 1, isStored: false }, 'the mem push exited 1'],
  [
    'a blob that the registry lacks',
    { part: 'disk', exitCode: 0, isStored: false },
    'the registry does not hold the disk blob',
  ],
])('#collectOutcomeProblems refuses %s', (_name, outcome, expected) => {
  expect(collectOutcomeProblems([outcome])).toStrictEqual([expected]);
});

test('#collectOutcomeProblems accepts a push that exited 0 and is stored', () => {
  expect(collectOutcomeProblems([{ part: 'mem', exitCode: 0, isStored: true }])).toStrictEqual([]);
});
