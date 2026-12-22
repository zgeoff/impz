import { expect, test } from 'bun:test';
import { defineOperation, queueOperation, readOpenOperations } from '@impz/durable';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { buildTransactionFailure } from './build-transaction-failure';
import { createTestDatabase } from './create-test-database';

async function setupTest() {
  const database = await createTestDatabase();

  const tidy = defineOperation<{ readonly room: string }, ImpTransaction>({
    kind: 'room.tidy',
    parseParams: () => ({ room: 'hall' }),
    steps: { sweep: { onRestart: 'rerun', run: () => Promise.resolve(undefined) } },
  });

  const failure = buildTransactionFailure();
  const wrapped = failure.wrap(database.db);

  return {
    failure,
    queueTidy: () =>
      wrapped.transaction().execute((trx) =>
        queueOperation(
          trx,
          tidy,
          {
            params: { room: 'hall' },
            now: 1_800_000_000_000,
            principal: 'owner',
            targetId: null,
            parentId: null,
            retryKey: null,
          },
          buildTimeSortedIds(),
        ),
      ),
    readOpen: () => readOpenOperations(wrapped),
  };
}

test('it passes the transactions of a database that was never armed', async () => {
  const ctx = await setupTest();

  await ctx.queueTidy();

  const open = await ctx.readOpen();

  expect(open.map((operation) => operation.kind)).toStrictEqual(['room.tidy']);
});

test('it throws the first transaction after it is armed, and writes nothing', async () => {
  const ctx = await setupTest();

  ctx.failure.arm();

  await expect(ctx.queueTidy()).rejects.toThrowWithMessage(Error, 'the database failed');
  await expect(ctx.readOpen()).resolves.toStrictEqual([]);
});

test('it passes the transactions that follow the one it failed', async () => {
  const ctx = await setupTest();

  ctx.failure.arm();

  await ctx.queueTidy().catch(() => {});
  await ctx.queueTidy();

  const open = await ctx.readOpen();

  expect(open.map((operation) => operation.kind)).toStrictEqual(['room.tidy']);
});

test('it throws the first read of the armed table, and passes the reads that follow', async () => {
  const ctx = await setupTest();

  ctx.failure.armRead('operations');

  await expect(ctx.readOpen()).rejects.toThrowWithMessage(Error, 'the database failed');
  await expect(ctx.readOpen()).resolves.toStrictEqual([]);
});

test('it passes the transactions it was told to skip, then throws the next one', async () => {
  const ctx = await setupTest();

  ctx.failure.arm(1);

  await ctx.queueTidy();

  await expect(ctx.queueTidy()).rejects.toThrowWithMessage(Error, 'the database failed');

  const open = await ctx.readOpen();

  expect(open.map((operation) => operation.kind)).toStrictEqual(['room.tidy']);
});
