import { expect, test } from 'bun:test';
import { defineOperation, queueOperation, readOpenOperations } from '@impz/durable';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { buildOperationKiller } from './build-operation-killer';
import { createTestDatabase } from './create-test-database';

async function setupTest(moment: 'before-commit' | 'after-commit', table?: string) {
  const database = await createTestDatabase();

  const tidy = defineOperation<{ readonly room: string }, ImpTransaction>({
    kind: 'room.tidy',
    parseParams: () => ({ room: 'hall' }),
    steps: { sweep: { onRestart: 'rerun', run: () => Promise.resolve(undefined) } },
  });

  const killer = buildOperationKiller({
    stopAt: 1,
    moment,
    ...(table !== undefined && { table }),
  });

  const wrapped = killer.wrap(database.db);

  return {
    killer,
    queueTidy: () =>
      wrapped.transaction().execute((trx) =>
        queueOperation(trx, tidy, {
          params: { room: 'hall' },
          now: 1_800_000_000_000,
          principal: 'owner',
          targetId: null,
          parentId: null,
          retryKey: null,
        }),
      ),
    readOpen: () => readOpenOperations(database.db),
    wrapAgain: () => killer.wrap(database.db) === database.db,
  };
}

test('it rolls back the write of the transaction it dies at, before its commit', async () => {
  const ctx = await setupTest('before-commit');

  void ctx.queueTidy();

  await ctx.killer.stopped;

  expect(ctx.readOpen()).resolves.toStrictEqual([]);
});

test('it keeps the write of the transaction it dies at, after its commit', async () => {
  const ctx = await setupTest('after-commit');

  void ctx.queueTidy();

  await ctx.killer.stopped;

  const open = await ctx.readOpen();

  expect(open.map((operation) => operation.kind)).toStrictEqual(['room.tidy']);
});

test('it hands an impd that starts after the death the plain database', async () => {
  const ctx = await setupTest('after-commit');

  void ctx.queueTidy();

  await ctx.killer.stopped;

  expect(ctx.wrapAgain()).toBeTrue();
});

test('it counts the transactions that write an operation', async () => {
  const ctx = await setupTest('after-commit');

  void ctx.queueTidy();

  await ctx.killer.stopped;

  expect(ctx.killer.countWrites()).toBe(1);
});

test('it counts no write of an operation, and lets it commit, when it names another table', async () => {
  const ctx = await setupTest('before-commit', 'set_indexes');

  await ctx.queueTidy();

  const open = await ctx.readOpen();

  expect({
    open: open.map((operation) => operation.kind),
    writes: ctx.killer.countWrites(),
  }).toStrictEqual({ open: ['room.tidy'], writes: 0 });
});
