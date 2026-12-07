import { expect, test } from 'bun:test';
import { buildStubLiveGuard } from './build-stub-live-guard';
import { createTestDatabase } from './create-test-database';

test('it records a call with no queries and a call with the database as outside a transaction', async () => {
  const ctx = await createTestDatabase();

  const stub = buildStubLiveGuard();

  await stub.guard();
  await stub.guard(ctx.db);

  expect(stub.inTransaction).toStrictEqual([false, false]);
});

test('it records a call with a transaction’s queries as inside one', async () => {
  const ctx = await createTestDatabase();

  const stub = buildStubLiveGuard();

  await ctx.db.transaction().execute((trx) => stub.guard(trx));

  expect(stub.inTransaction).toStrictEqual([true]);
});
