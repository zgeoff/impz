import { expect, test } from 'bun:test';
import { runMoveSweep } from '../../../test-utils/features/run-move-sweep';
import { runMoveTrial } from '../../../test-utils/features/run-move-trial';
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

test('it finds an imp that no host has once the ticket that brings it is lost', async () => {
  const trial = await runMoveTrial({
    victim: 'source',
    state: 'sleeping',
    stopAt: (point, writes) =>
      point.kind === 'commit' &&
      point.moment === 'after' &&
      writes.some(
        (write) => write.sql.includes('"send_tickets"') && write.parameters.includes('offered'),
      ),
    breakRecords: async (databases) => {
      await runSql(databases.source, 'DELETE FROM send_tickets');
      await runSql(databases.source, 'DELETE FROM imps');
      await runSql(databases.target, 'DELETE FROM receive_tickets');
      await runSql(databases.target, 'DELETE FROM imps');
    },
  });

  expect(trial).toStrictEqual({
    deaths: ['after commit', null],
    endedAt: 'source',
    wrong: ['neither host has the imp'],
  });
});
