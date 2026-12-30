import { expect, onTestFinished, test } from 'bun:test';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { defineOperation } from '@impz/durable';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import { openMigratedCopy } from '@impz/testing/stand-in/platform/open-migrated-copy';
import invariant from 'tiny-invariant';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import { buildSeeder } from '../test-utils/build-seeder';
import { seedMoveClaim } from '../test-utils/platform/seed-move-claim';
import { createStorageGate } from '../vm/storage/storage-gate';
import { createImpdTables } from './create-impd-tables';
import { createImpdOperations } from './register-reconcilers';

async function setupTest() {
  const db = await openMigratedCopy(() => 100);

  onTestFinished(() => db.destroy());

  const storageGate = createStorageGate();
  const entered = Promise.withResolvers<void>();

  const write = async () => {
    entered.resolve();

    await storageGate.join(async () => {});
  };

  // a step that waits for the gate inside its own transaction, as a rename of files does
  const move = defineOperation<{ readonly name: string }, ImpTransaction>({
    kind: 'files.move',
    parseParams: () => ({ name: 'files' }),
    steps: {
      commit: {
        onRestart: 'rerun',
        run: () => Promise.resolve({ write }),
      },
    },
  });

  const runner = createImpdOperations({
    db,
    now: () => Date.UTC(2026, 0, 1),
    ids: buildTimeSortedIds(),
    pause: () => Promise.resolve(),
    storageGate,
    definitions: [move],
  });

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
      storageGate,
      definitions: [transfer],
    });

  return {
    db,
    storageGate,
    entered,
    move,
    runner,
    transfer,
    startRunner,
    core: assembly.tableCore,
    seed: buildSeeder({ db }),
  };
}

test('it finishes an operation whose transaction waits for the gate while a sweep holds it', async () => {
  const ctx = await setupTest();

  const queued = await ctx.runner.start(ctx.move, {
    params: { name: 'files' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  const expired = Promise.withResolvers<void>();

  const timer = setTimeout(() => {
    expired.resolve();
  }, 1000);

  onTestFinished(() => {
    clearTimeout(timer);
  });

  const sweepStarted = Promise.withResolvers<void>();

  const sweep = ctx.storageGate.runAlone(async () => {
    sweepStarted.resolve();

    // an unguarded transaction opens within these turns, and the sweep's read then waits for it
    for (let turn = 0; turn < 50; turn += 1) {
      await Promise.race([ctx.entered.promise, yieldTurn()]);
    }

    return ctx.db.selectFrom('imps').select('id').execute();
  }, 10_000);

  await sweepStarted.promise;

  const running = ctx.runner.run(queued.operationId);

  const settled = await Promise.race([
    Promise.all([sweep, running]).then(() => 'finished'),
    expired.promise.then(() => 'stuck'),
  ]);

  expect(settled).toBe('finished');
});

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
