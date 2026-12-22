import { expect, test } from 'bun:test';
import { defineOperation, queueOperation } from '@impz/durable';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import { ignoreRejection } from '@zgeoff/std';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { buildKillerChain } from './build-killer-chain';
import { buildOperationKiller } from './build-operation-killer';
import { createTestDatabase } from './create-test-database';

async function setupTest() {
  const database = await createTestDatabase();

  const tidy = defineOperation<{ readonly room: string }, ImpTransaction>({
    kind: 'room.tidy',
    parseParams: () => ({ room: 'hall' }),
    steps: { sweep: { onRestart: 'rerun', run: () => Promise.resolve(undefined) } },
  });

  const first = buildOperationKiller({ stopAt: 1, moment: 'after-commit' });
  const second = buildOperationKiller({ stopAt: 1, moment: 'after-commit' });

  return {
    db: database.db,
    first,
    second,
    chain: buildKillerChain([first, second]),

    // a write that the killer of the database counts, which never returns once it kills
    queueTidy: (db: ImpDatabase) =>
      db.transaction().execute((trx) =>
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
  };
}

test('#buildKillerChain gives the first killer to each impd that starts while it is alive', async () => {
  const ctx = await setupTest();

  ignoreRejection(
    ctx.queueTidy(ctx.chain.wrap(ctx.db)),
    'the killer hangs this call at its cut, and the test reads what is left',
  );

  await ctx.first.stopped;

  expect({ first: ctx.first.countWrites(), second: ctx.second.countWrites() }).toStrictEqual({
    first: 1,
    second: 0,
  });
});

test('#buildKillerChain gives the second killer to the impd that starts after the first died', async () => {
  const ctx = await setupTest();

  ignoreRejection(
    ctx.queueTidy(ctx.chain.wrap(ctx.db)),
    'the killer hangs this call at its cut, and the test reads what is left',
  );

  await ctx.first.stopped;

  ignoreRejection(
    ctx.queueTidy(ctx.chain.wrap(ctx.db)),
    'the killer hangs this call at its cut, and the test reads what is left',
  );

  await ctx.second.stopped;

  expect(ctx.second.countWrites()).toBe(1);
});

test('#buildKillerChain hands the plain database to an impd after the last killer died', async () => {
  const ctx = await setupTest();

  ignoreRejection(
    ctx.queueTidy(ctx.chain.wrap(ctx.db)),
    'the killer hangs this call at its cut, and the test reads what is left',
  );

  await ctx.first.stopped;

  ignoreRejection(
    ctx.queueTidy(ctx.chain.wrap(ctx.db)),
    'the killer hangs this call at its cut, and the test reads what is left',
  );

  await ctx.second.stopped;

  expect(ctx.chain.wrap(ctx.db)).toBe(ctx.db);
});
