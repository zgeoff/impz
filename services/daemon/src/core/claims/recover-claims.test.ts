import { expect, onTestFinished, test } from 'bun:test';
import { defineOperation, queueOperation } from '@impz/durable';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import { createBackgroundWork } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import { createImpdOperations } from '../../impd/register-reconcilers';
import { readImpWorkIds } from '../../imps/imps/read-imp-work-ids';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { seedImp } from '../../test-utils/platform/seed-imp';
import { seedImpClaim } from '../../test-utils/platform/seed-imp-claim';
import { createStorageGate } from '../../vm/storage/storage-gate';
import { openTableCore } from '../tables/open-table-core';

async function setupTest() {
  const db = await createTestDatabase();

  const clock = createFakeClock();

  const stopping = new AbortController();

  const background = createBackgroundWork({
    onError: (error) => {
      throw error;
    },
  });

  onTestFinished(async () => {
    stopping.abort();

    await background.stop(1000);
  });

  const core = await openTableCore(db.db, {
    columns: {},
    existing: [],
    reservedLabels: [],
    activity: { isBusy: () => false, uses: () => ({}) },
  });

  const options = {
    clock,
    stopping: stopping.signal,
    background,
    readBusy: () => readImpWorkIds(db.db),
  };

  return { ...db, clock, core, options };
}

test('it opens after the shared startup budget while recovery continues', async () => {
  const ctx = await setupTest();
  const imp = await seedImp(ctx);

  await seedImpClaim(ctx, imp.id);

  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const finished: string[] = [];

  onTestFinished(() => gate.resolve());

  ctx.core.openClaims({
    feature: 'moves',
    recover: async (_imp, key) => {
      started.resolve();

      await gate.promise;

      finished.push(key);
    },
  });

  const recovered = ctx.core.recoverClaims(ctx.options);

  await started.promise;

  ctx.clock.advance(30_000);

  await recovered;

  expect(finished).toStrictEqual([]);

  gate.resolve();

  await waitFor(() => expect(finished).toStrictEqual(['leaving/t1']));
});

test('it defers a claim with open stored work until that work finishes', async () => {
  const ctx = await setupTest();
  const imp = await seedImp(ctx);

  await seedImpClaim(ctx, imp.id);

  const definition = defineOperation<null, ImpTransaction>({
    kind: 'finish-test-work',
    parseParams: () => null,
    steps: { finish: { onRestart: 'rerun', run: () => Promise.resolve({}) } },
  });

  const ids = buildTimeSortedIds();

  const work = await withImpTransaction(ctx.db, (trx, at) =>
    queueOperation(
      trx,
      definition,
      {
        targetId: imp.id,
        parentId: null,
        principal: 'impd',
        params: null,
        retryKey: null,
        now: at,
      },
      ids,
    ),
  );

  const runner = createImpdOperations({
    db: ctx.db,
    definitions: [definition],
    ids,
    storageGate: createStorageGate(),
    now: ctx.clock.now,
    pause: ctx.clock.sleep,
  });

  onTestFinished(runner.stop);

  const seen: string[] = [];

  ctx.core.openClaims({
    feature: 'moves',
    recover: (_imp, key) => {
      seen.push(key);

      return Promise.resolve();
    },
  });

  await ctx.core.recoverClaims(ctx.options);

  expect(seen).toStrictEqual([]);

  await runner.run(work.operationId);

  await waitFor(() => expect(seen).toStrictEqual(['leaving/t1']));
});
