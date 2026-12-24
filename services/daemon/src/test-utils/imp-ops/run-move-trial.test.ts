import { expect, test } from 'bun:test';
import { runSql } from '../platform/run-sql';
import { runMoveTrial } from './run-move-trial';

test('it moves the imp whole when nobody dies', async () => {
  const trial = await runMoveTrial({ victim: 'source', stopAt: 10_000 });

  expect(trial).toMatchObject({ label: null, secondLabel: null, at: 'target', wrong: [] });
});

test('it leaves the imp on the source when the target dies before the move begins', async () => {
  const trial = await runMoveTrial({ victim: 'target', stopAt: 1 });

  expect(trial).toMatchObject({ label: 'before a commit', at: 'source', wrong: [] });
});

test('it finds two usable imps when the source forgets its claims after the handover', async () => {
  const trial = await runMoveTrial({
    victim: 'source',
    stopAt: 40,
    settleMs: 500,
    breakRecord: async (db) => {
      await runSql(db, 'DELETE FROM imp_claims');
    },
  });

  expect({ at: trial.at, isWrong: trial.wrong.length > 0 }).toStrictEqual({
    at: 'both',
    isWrong: true,
  });
});

test('it finds no usable imp when the source forgets a ticket that it has to abort', async () => {
  const trial = await runMoveTrial({
    victim: 'source',
    stopAt: 14,
    settleMs: 500,
    breakRecord: async (db) => {
      await runSql(db, 'DELETE FROM send_tickets');
    },
  });

  expect({ at: trial.at, isWrong: trial.wrong.length > 0 }).toStrictEqual({
    at: 'neither',
    isWrong: true,
  });
});
