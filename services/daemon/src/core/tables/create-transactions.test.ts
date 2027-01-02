import { expect, test } from 'bun:test';
import { peek } from 'bun';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { createTurns } from '../turns/create-turns';
import { createTransactions } from './create-transactions';
import { buildRefused } from './refused';
import type { Refused } from './refused';

async function setupTest() {
  const ctx = await createTestDatabase();

  return { db: ctx.db, transactions: createTransactions(ctx.db), turns: createTurns(() => {}) };
}

test('it wakes no reader of the event log for a commit that wrote only record rows', async () => {
  const ctx = await setupTest();

  const change = ctx.db.log.changes.next(new AbortController().signal);

  await ctx.transactions.transact((trx) =>
    ctx.transactions.write(trx, () => Promise.resolve(null), 'record'),
  );

  expect(peek.status(change)).toBe('pending');
});

test('it wakes no reader of the event log for a commit that reads beside its record rows', async () => {
  const ctx = await setupTest();

  const change = ctx.db.log.changes.next(new AbortController().signal);

  await ctx.transactions.transact(async (trx) => {
    await ctx.transactions.write(trx, () => Promise.resolve(null), 'record');

    ctx.transactions.read(trx);

    return null;
  });

  expect(peek.status(change)).toBe('pending');
});

test('it wakes the readers of the event log for a record row beside a change of state', async () => {
  const ctx = await setupTest();

  const change = ctx.db.log.changes.next(new AbortController().signal);

  await ctx.transactions.transact(async (trx) => {
    await ctx.transactions.write(trx, () => Promise.resolve(null), 'record');

    return ctx.transactions.write(trx, () => Promise.resolve(null));
  });

  expect(peek.status(change)).toBe('fulfilled');
});

test('it refuses nesting before a second transaction waits for the first', async () => {
  const ctx = await setupTest();

  await expect(
    ctx.transactions.transact(() => ctx.transactions.transact(() => Promise.resolve(null))),
  ).rejects.toThrow('would wait');
});

test('it refuses a read that omits the active transaction', async () => {
  const ctx = await setupTest();

  await expect(
    ctx.transactions.transact(() => Promise.resolve(ctx.transactions.read())),
  ).rejects.toThrow('would wait');
});

test('it refuses a copied transaction even while the original is live', async () => {
  const ctx = await setupTest();

  await expect(
    ctx.transactions.transact((trx) => Promise.resolve(ctx.transactions.read({ ...trx }))),
  ).rejects.toThrow('outside');
});

test('it refuses another store even with the active transaction', async () => {
  const ctx = await setupTest();

  const other = createTransactions(ctx.db);

  await expect(
    ctx.transactions.transact((trx) => Promise.resolve(other.read(trx))),
  ).rejects.toThrow('live transaction');
});

test('it rejects a transaction captured before commit', async () => {
  const ctx = await setupTest();

  const read = await ctx.transactions.transact((trx) =>
    Promise.resolve(() => ctx.transactions.read(trx)),
  );

  expect(read).toThrow('outside');
});

test('it rejects a transaction captured before rollback', async () => {
  const ctx = await setupTest();

  const captured = Promise.withResolvers<() => unknown>();

  await ctx.transactions.transact((trx) => {
    captured.resolve(() => ctx.transactions.read(trx));

    return Promise.resolve(buildRefused('TEST', 'Refused.'));
  });

  const read = await captured.promise;

  expect(read).toThrow('outside');
});

test('it rejects a waiting turn from a transaction', async () => {
  const ctx = await setupTest();

  await expect(
    ctx.transactions.transact(() => ctx.turns.withImp('cove', () => Promise.resolve(null))),
  ).rejects.toThrow('would wait');
});

test('it rejects a nonblocking turn from a transaction', async () => {
  const ctx = await setupTest();

  await expect(
    ctx.transactions.transact(() => ctx.turns.tryWithImp('cove', () => Promise.resolve(null))),
  ).rejects.toThrow('would wait');
});

test('it lets a turn open a transaction', async () => {
  const ctx = await setupTest();

  const result = await ctx.turns.withImp('cove', () =>
    ctx.transactions.transact((trx) => Promise.resolve(ctx.transactions.read(trx).isTransaction)),
  );

  expect(result).toBe(true);
});

test('it releases inherited async work when the transaction ends', async () => {
  const ctx = await setupTest();

  const work = () => Promise.resolve(ctx.turns.isTaken('cove'));
  const released = Promise.withResolvers<void>();
  const child = Promise.withResolvers<boolean | Refused>();

  await ctx.transactions.transact(() => {
    child.resolve(released.promise.then(() => ctx.turns.withImp('cove', work)));

    return Promise.resolve(null);
  });

  released.resolve();

  await expect(child.promise).resolves.toBe(true);
});

test('it rejects waiting for all turns while a transaction is open', async () => {
  const ctx = await setupTest();

  await expect(ctx.transactions.transact(() => ctx.turns.waitForAll())).rejects.toThrow(
    'would wait',
  );
});
