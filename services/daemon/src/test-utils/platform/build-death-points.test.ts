import { expect, test } from 'bun:test';
import { defineOperation, queueOperation, readOpenOperations } from '@impz/durable';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import { ignoreRejection } from '@zgeoff/std';
import { peek } from 'bun';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { buildDeathPoints } from './build-death-points';
import type { DeathPoint } from './build-death-points';
import { createTestDatabase } from './create-test-database';

async function setupTest(stopAt: number) {
  const database = await createTestDatabase();

  const reached: DeathPoint[] = [];

  const points = buildDeathPoints({
    stopAt,
    act: (point) => {
      reached.push(point);

      return Promise.resolve(true);
    },
  });

  const tidy = defineOperation<{ readonly room: string }, ImpTransaction>({
    kind: 'room.tidy',
    parseParams: () => ({ room: 'hall' }),
    steps: { sweep: { onRestart: 'rerun', run: () => Promise.resolve(undefined) } },
  });

  const wrapped = points.wrapDatabase(database.db);

  return {
    points,
    reached,
    queueTidy: () =>
      wrapped.transaction().execute((trx) =>
        queueOperation(
          trx,
          tidy,
          {
            params: { room: 'hall' },
            now: Date.UTC(2026, 0, 1),
            principal: 'owner',
            targetId: null,
            parentId: null,
            retryKey: null,
          },
          buildTimeSortedIds(),
        ),
      ),
    countOpen: async () => {
      const open = await readOpenOperations(database.db);

      return open.length;
    },
    isPlainAgain: () => points.wrapDatabase(database.db) === database.db,
  };
}

test('it counts the places around a commit and a call once armed', async () => {
  const ctx = await setupTest(Number.MAX_SAFE_INTEGER);

  await ctx.queueTidy();

  ctx.points.arm();

  await ctx.queueTidy();
  await ctx.points.wrapCall('sweep', () => Promise.resolve());

  expect(ctx.points.labels).toStrictEqual([
    'before a commit',
    'after a commit',
    'before sweep',
    'after sweep',
  ]);
});

test.each([
  { stopAt: 1, label: 'before a commit', isInTransaction: true, open: 0 },
  { stopAt: 2, label: 'after a commit', isInTransaction: false, open: 1 },
])('it dies $label and answers no caller', async (row) => {
  const ctx = await setupTest(row.stopAt);

  ctx.points.arm();

  const queued = ctx.queueTidy();

  ignoreRejection(queued, 'a call into a dead process never ends');

  await ctx.points.died;

  // the rollback ends before the next read of the same connection
  expect({
    open: await ctx.countOpen(),
    answer: peek.status(queued),
    reached: ctx.reached,
    isPlainAgain: ctx.isPlainAgain(),
  }).toStrictEqual({
    open: row.open,
    answer: 'pending',
    reached: [{ label: row.label, isInTransaction: row.isInTransaction }],
    isPlainAgain: true,
  });
});

test('it counts no write of a caller that runs outside', async () => {
  const ctx = await setupTest(1);

  ctx.points.arm();

  await ctx.points.runOutside(ctx.queueTidy);

  expect(ctx.points.labels).toBeEmpty();
});
