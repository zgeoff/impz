import { expect, test } from 'bun:test';
import { withImpTransaction } from '../../../platform/db/with-imp-transaction';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { readLoggedEvents } from '../../../test-utils/platform/read-logged-events';
import { seedImp } from '../../../test-utils/platform/seed-imp';
import { removeImpRow } from './remove-imp-row';

test('it reports a removed imp as removed', async () => {
  const ctx = await createTestDatabase();
  const imp = await seedImp(ctx);
  const isRemoved = await withImpTransaction(ctx.db, (trx, at) => removeImpRow(trx, imp.id, at));

  expect(isRemoved).toBeTrue();
});

test('it emits one ImpRemoved', async () => {
  const ctx = await createTestDatabase();
  const imp = await seedImp(ctx);
  const head = await ctx.db.log.readHead();

  await withImpTransaction(ctx.db, (trx, at) => removeImpRow(trx, imp.id, at));

  const logged = await readLoggedEvents(ctx.db, head);

  expect(logged).toStrictEqual([{ ev: 'ImpRemoved', imp, seq: head + 1, at: expect.any(Date) }]);
});

test('it reports an imp that is gone already as not removed', async () => {
  const ctx = await createTestDatabase();
  const isRemoved = await withImpTransaction(ctx.db, (trx, at) => removeImpRow(trx, 'missing', at));

  expect(isRemoved).toBeFalse();
});
