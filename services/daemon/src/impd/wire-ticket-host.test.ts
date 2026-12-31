import { expect, test } from 'bun:test';
import { runArrivalSweep } from '../test-utils/imp-ops/run-arrival-sweep';
import { runArrivalTrial } from '../test-utils/imp-ops/run-arrival-trial';
import { runSql } from '../test-utils/platform/run-sql';

test('it takes a stopped imp with its checkpoints and its grants', async () => {
  const trial = await runArrivalTrial({ stopAt: Number.MAX_SAFE_INTEGER });

  expect(trial).toStrictEqual({ deaths: [null, null], wrong: [] });
});

test('it takes a sleeping imp, which wakes on the memory that came with it', async () => {
  const trial = await runArrivalTrial({ stopAt: Number.MAX_SAFE_INTEGER, isAsleep: true });

  expect(trial).toStrictEqual({ deaths: [null, null], wrong: [] });
});

test('it keeps nothing of an imp whose source gave the move up', async () => {
  const trial = await runArrivalTrial({ stopAt: Number.MAX_SAFE_INTEGER, isGivenUp: true });

  expect(trial).toStrictEqual({ deaths: [null, null], wrong: [] });
});

test.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])(
  'it ends with one whole stopped imp when impd is killed at any one point, part %d of 10',
  async (part) => {
    const sweep = await runArrivalSweep({ part, parts: 10 });

    expect(sweep).toStrictEqual({ hasDied: true, wrong: [] });
  },
);

test.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])(
  'it ends with one whole sleeping imp when impd is killed at any one point, part %d of 12',
  async (part) => {
    const sweep = await runArrivalSweep({ part, parts: 12, isAsleep: true });

    expect(sweep).toStrictEqual({ hasDied: true, wrong: [] });
  },
);

test.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16])(
  'it ends with one whole imp when impd is killed at any point and again after it starts, part %d of 17',
  async (part) => {
    const sweep = await runArrivalSweep({ part, parts: 17, isAsleep: true, isTwice: true });

    expect(sweep).toStrictEqual({ hasDied: true, wrong: [] });
  },
);

test.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15])(
  'it keeps nothing of an imp whose source gave the move up when impd is killed twice, part %d of 16',
  async (part) => {
    const sweep = await runArrivalSweep({ part, parts: 16, isGivenUp: true, isTwice: true });

    expect(sweep).toStrictEqual({ hasDied: true, wrong: [] });
  },
);

test('it finds an imp that no host has once the ticket that brings it is lost', async () => {
  const trial = await runArrivalTrial({
    stopAt: 50,
    settleMs: 100,
    breakRecord: async (db) => {
      await runSql(db, 'DELETE FROM receive_tickets');
      await runSql(db, 'DELETE FROM imps');
    },
  });

  expect(trial.wrong).not.toStrictEqual([]);
});
