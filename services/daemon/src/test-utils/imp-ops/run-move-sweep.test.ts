import { expect, test } from 'bun:test';
import { runMoveSweep } from './run-move-sweep';

test.each(Array.from({ length: 14 }, (_, index) => ({ index, count: 14 })))(
  'it ends with one whole imp when the source dies, part $index',
  async (part) => {
    const trials = await runMoveSweep({ victim: 'source', part });

    expect(trials.length).toBeGreaterThan(1);
    expect(trials.flatMap((trial) => trial.wrong)).toStrictEqual([]);
  },
);

test.each(Array.from({ length: 14 }, (_, index) => ({ index, count: 14 })))(
  'it ends with one whole imp when the target dies, part $index',
  async (part) => {
    const trials = await runMoveSweep({ victim: 'target', part });

    expect(trials.length).toBeGreaterThan(1);
    expect(trials.flatMap((trial) => trial.wrong)).toStrictEqual([]);
  },
);

test.each([
  { victim: 'source', part: { index: 9, count: 12 }, stopAgainAt: 3 },
  { victim: 'source', part: { index: 11, count: 12 }, stopAgainAt: 7 },
  { victim: 'target', part: { index: 5, count: 12 }, stopAgainAt: 4 },
  { victim: 'target', part: { index: 8, count: 12 }, stopAgainAt: 11 },
] as const)(
  'it ends with one whole imp when the $victim dies again at point $stopAgainAt of its next life',
  async (input) => {
    const trials = await runMoveSweep(input);

    expect(trials.length).toBeGreaterThan(1);
    expect(trials.flatMap((trial) => trial.wrong)).toStrictEqual([]);
  },
);
