import { expect, test } from 'bun:test';
import { runRestoreSweep } from './run-restore-sweep';

test('it runs the points of its part alone', async () => {
  const trials = await runRestoreSweep({
    storage: 'xfs',
    stateBefore: 'stopped',
    event: 'die',
    isBootFailing: false,
    part: { index: 1, count: 12 },
  });

  expect(trials.map((trial) => trial.label)).toStrictEqual([
    'after a commit',
    expect.any(String),
    expect.any(String),
  ]);
});
