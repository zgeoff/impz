import { expect, test } from 'bun:test';
import { runMoveSweep } from '../../../test-utils/imp-ops/run-move-sweep';
import { runMoveTrial } from '../../../test-utils/imp-ops/run-move-trial';
import { runSql } from '../../../test-utils/platform/run-sql';

test.each(Array.from({ length: 48 }, (_, part) => part))(
  'it ends with one usable imp when the source is killed at any one point, part %d of 48',
  async (part) => {
    const sweep = await runMoveSweep({
      victim: 'source',
      state: 'running',
      part,
      parts: 48,
      endPoint: 160,
    });

    expect(sweep).toStrictEqual({ deaths: [1], wrong: [] });
  },
);

test.each(Array.from({ length: 72 }, (_, part) => part))(
  'it ends with one usable imp when the source is killed at any point and again after it starts, part %d of 72',
  async (part) => {
    const sweep = await runMoveSweep({
      victim: 'source',
      state: 'sleeping',
      isTwice: true,
      part,
      parts: 72,
      endPoint: 164,
    });

    expect(sweep).toStrictEqual({ deaths: [2], wrong: [] });
  },
);

test.each(Array.from({ length: 36 }, (_, part) => part))(
  'it ends with one usable imp when the source gives up and is killed twice, part %d of 36',
  async (part) => {
    const sweep = await runMoveSweep({
      victim: 'source',
      state: 'sleeping',
      givenUpAt: 'source',
      isTwice: true,
      part,
      parts: 36,
      endPoint: 86,
    });

    expect(sweep).toStrictEqual({ deaths: [2], wrong: [] });
  },
);

test.each(Array.from({ length: 38 }, (_, part) => part))(
  'it ends with one usable imp when the target gives up and the source is killed twice, part %d of 38',
  async (part) => {
    const sweep = await runMoveSweep({
      victim: 'source',
      state: 'sleeping',
      givenUpAt: 'target',
      isTwice: true,
      part,
      parts: 38,
      endPoint: 92,
    });

    expect(sweep).toStrictEqual({ deaths: [2], wrong: [] });
  },
);

test('it finds an imp that no host has once the ticket that brings it is lost', async () => {
  const trial = await runMoveTrial({
    victim: 'source',
    state: 'sleeping',
    stopAt: 60,
    settleMs: 100,
    breakRecords: async (databases) => {
      await runSql(databases.source, 'DELETE FROM send_tickets');
      await runSql(databases.source, 'DELETE FROM imps');
      await runSql(databases.target, 'DELETE FROM receive_tickets');
      await runSql(databases.target, 'DELETE FROM imps');
    },
  });

  expect(trial.wrong).not.toStrictEqual([]);
});
