import { expect, onTestFinished, test } from 'bun:test';
import { openMigratedCopy } from '@impz/testing/stand-in/platform/open-migrated-copy';
import { sql } from 'kysely';
import { withImpSavepoint, withImpTransaction } from './with-imp-transaction';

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

test('it rolls back only a failed optional write and keeps successful writes in the outer transaction', async () => {
  const ctx = await setupTest();

  await sql`create temp table notes (label text)`.execute(ctx.db);

  await withImpTransaction(ctx.db, async (trx) => {
    await withImpSavepoint(trx, async (inner) => {
      await sql`insert into notes values ('keep')`.execute(inner);
    });

    await expect(
      withImpSavepoint(trx, async (inner) => {
        await sql`insert into notes values ('partial')`.execute(inner);

        throw new Error('hook failed');
      }),
    ).rejects.toThrow('hook failed');

    await sql`insert into notes values ('stop')`.execute(trx);
  });

  await expect(
    withImpTransaction(ctx.db, async (trx) => {
      await withImpSavepoint(trx, async (inner) => {
        await sql`insert into notes values ('retry')`.execute(inner);
      });

      throw new Error('halt failed');
    }),
  ).rejects.toThrow('halt failed');

  const result = await sql`select label from notes order by label`.execute(ctx.db);

  expect(result.rows).toStrictEqual([{ label: 'keep' }, { label: 'stop' }]);
});
