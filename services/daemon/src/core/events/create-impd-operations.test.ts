import { expect, onTestFinished, test } from 'bun:test';
import { defineOperation } from '@impz/durable';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import { openMigratedCopy } from '@impz/testing/stand-in/platform/open-migrated-copy';
import invariant from 'tiny-invariant';
import { createImpdTables } from '../../impd/create-impd-tables';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { buildSeeder } from '../../test-utils/build-seeder';
import { seedMoveClaim } from '../../test-utils/platform/seed-move-claim';
import { createImpdOperations } from './create-impd-operations';

async function setupTest() {
  const db = await openMigratedCopy(() => 100);

  onTestFinished(() => db.destroy());

  const assembly = await createImpdTables(
    db,
    {
      withImp: () => {
        throw new Error('Unexpected turn.');
      },
      requireRunningImp: () => {
        throw new Error('Unexpected start.');
      },
      countTurnQueue: () => 0,
      tracker: { count: () => 0 },
    },
    null,
  );

  const transfer = defineOperation<{ readonly id: string }, ImpTransaction>({
    kind: 'imp.transfer',
    parseParams: (params) => {
      invariant(
        typeof params === 'object' &&
          params !== null &&
          'id' in params &&
          typeof params.id === 'string',
      );

      return { id: params.id };
    },
    steps: {
      mark: {
        onRestart: 'rerun',
        run: (ctx) =>
          Promise.resolve({
            write: async (trx) => {
              await seedMoveClaim(trx, 100, ctx.params.id, 'sending');
            },
          }),
      },
    },
  });

  const startRunner = () =>
    createImpdOperations({
      db,
      now: () => 100,
      ids: buildTimeSortedIds(),
      pause: () => Promise.resolve(),
      definitions: [transfer],
    });

  return {
    db,
    transfer,
    startRunner,
    core: assembly.tableCore,
    seed: buildSeeder({ db }),
  };
}

test('it reports the recovered commit once when a new runner resumes queued work', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.imp();

  const previous = ctx.startRunner();

  await previous.start(ctx.transfer, {
    params: { id: imp.id },
    principal: 'owner',
    targetId: imp.id,
    parentId: null,
    retryKey: null,
  });

  await previous.stop();

  const all: unknown[] = [];

  const before = await ctx.core.readViewImps([imp.id]);

  const next = ctx.startRunner();

  ctx.core.imps.followImps('all', (news) => {
    all.push(news);
  });

  await next.recover();
  await next.stop();

  const after = await ctx.core.readViewImps([imp.id]);

  expect(after[0]?.claim?.ownerMay).toBe('keep');
  expect(all).toStrictEqual([{ before: before[0], after: after[0] }]);
});
