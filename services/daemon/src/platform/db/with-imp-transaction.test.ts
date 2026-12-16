import { expect, onTestFinished, test } from 'bun:test';
import { openMigratedCopy } from '@impz/testing/stand-in/platform/open-migrated-copy';
import { withImpTransaction } from './with-imp-transaction';

async function setupTest() {
  const clock = { nowMs: 1000 };

  const db = await openMigratedCopy(() => clock.nowMs);

  onTestFinished(() => db.destroy());

  return { clock, db, run: () => withImpTransaction(db, (_trx, at) => Promise.resolve(at)) };
}

test('it stamps a transaction with the time it got the database, not the time it asked', async () => {
  const ctx = await setupTest();

  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();

  const holding = ctx.db.transaction().execute(async () => {
    entered.resolve();

    await gate.promise;
  });

  await entered.promise;

  const waiting = ctx.run();

  ctx.clock.nowMs = 5000;

  gate.resolve();

  await holding;

  const at = await waiting;

  expect(at).toBe(5000);
});
