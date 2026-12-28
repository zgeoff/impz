import { expect, onTestFinished, test } from 'bun:test';
import { openMigratedCopy } from '@impz/testing/stand-in/platform/open-migrated-copy';
import { sql } from 'kysely';
import { captureImpBefore, observeImpWrites } from './observe-imp-writes';
import {
  joinImpTransaction,
  publishJoined,
  withImpSavepoint,
  withImpTransaction,
} from './with-imp-transaction';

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
      await joinImpTransaction(ctx.db, inner, (conn) =>
        sql`insert into notes values ('keep')`.execute(conn),
      );
    });

    await expect(
      withImpSavepoint(trx, async (inner) => {
        await joinImpTransaction(ctx.db, inner, (conn) =>
          sql`insert into notes values ('partial')`.execute(conn),
        );

        throw new Error('hook failed');
      }),
    ).rejects.toThrow('hook failed');

    await sql`insert into notes values ('stop')`.execute(trx);
  });

  await expect(
    withImpTransaction(ctx.db, async (trx) => {
      await withImpSavepoint(trx, async (inner) => {
        await joinImpTransaction(ctx.db, inner, (conn) =>
          sql`insert into notes values ('retry')`.execute(conn),
        );
      });

      throw new Error('halt failed');
    }),
  ).rejects.toThrow('halt failed');

  const result = await sql`select label from notes order by label`.execute(ctx.db);

  expect(result.rows).toStrictEqual([{ label: 'keep' }, { label: 'stop' }]);
});

test('it revokes a failed hook before detached work can run under the next writer', async () => {
  const ctx = await setupTest();

  const resume = Promise.withResolvers<void>();
  const late = Promise.withResolvers<void>();

  await withImpTransaction(ctx.db, async (trx) => {
    const first = withImpSavepoint(trx, (joined) => {
      const publishLater = async () => {
        await resume.promise;

        publishJoined(joined, () => {
          throw new Error('escaped publication');
        });
      };

      late.resolve(publishLater());

      return Promise.reject(new Error('hook failed'));
    });

    await expect(first).rejects.toThrow('hook failed');

    await withImpSavepoint(trx, async () => {
      resume.resolve();

      await expect(late.promise).rejects.toThrow('outside');
    });
  });
});

test('it rolls back an unfinished joined write before allowing the next hook', async () => {
  const ctx = await setupTest();

  await sql`create temp table notes (label text)`.execute(ctx.db);

  const detached = Promise.withResolvers<unknown>();

  await withImpTransaction(ctx.db, async (trx) => {
    const first = withImpSavepoint(trx, (joined) => {
      detached.resolve(
        joinImpTransaction(ctx.db, joined, (conn) =>
          sql`insert into notes values ('late')`.execute(conn),
        ),
      );

      return Promise.resolve();
    });

    await expect(first).rejects.toThrow('unfinished');

    await detached.promise;

    await withImpSavepoint(trx, async (joined) => {
      await joinImpTransaction(ctx.db, joined, (conn) =>
        sql`insert into notes values ('next')`.execute(conn),
      );
    });
  });

  const rows = await sql`select label from notes`.execute(ctx.db);

  expect(rows.rows).toStrictEqual([{ label: 'next' }]);
});

test('it discards imp observations registered only inside a failed savepoint', async () => {
  const ctx = await setupTest();

  const delivered: string[] = [];

  observeImpWrites(ctx.db, (_trx, id) => {
    const notify = () => {
      delivered.push(id);
    };

    const finish = () => Promise.resolve(() => notify);

    return Promise.resolve(finish);
  });

  await withImpTransaction(ctx.db, async (trx) => {
    await captureImpBefore(trx, 'earlier');

    const failed = withImpSavepoint(trx, async (joined) => {
      await joinImpTransaction(ctx.db, joined, async (conn) => {
        await captureImpBefore(conn, 'earlier');
        await captureImpBefore(conn, 'rolled back');
      });

      throw new Error('hook failed');
    });

    await expect(failed).rejects.toThrow('hook failed');

    await captureImpBefore(trx, 'later');
  });

  expect(delivered).toStrictEqual(['earlier', 'later']);
});

test('it rejects a copied hook token and a different database', async () => {
  const ctx = await setupTest();
  const other = await setupTest();

  await withImpTransaction(ctx.db, async (trx) => {
    await withImpSavepoint(trx, async (joined) => {
      await expect(
        joinImpTransaction(ctx.db, { ...joined }, () => Promise.resolve()),
      ).rejects.toThrow('outside');

      await expect(joinImpTransaction(other.db, joined, () => Promise.resolve())).rejects.toThrow(
        'this database',
      );
    });
  });
});
