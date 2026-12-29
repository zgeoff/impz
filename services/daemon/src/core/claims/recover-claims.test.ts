import { expect, onTestFinished, test } from 'bun:test';
import { defineOperation, queueOperation } from '@impz/durable';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import { createBackgroundWork } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import { createImpdOperations } from '../../impd/register-reconcilers';
import { readImpWorkIds } from '../../imps/imps/read-imp-work-ids';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { seedImp } from '../../test-utils/platform/seed-imp';
import { seedImpClaim } from '../../test-utils/platform/seed-imp-claim';
import { createStorageGate } from '../../vm/storage/storage-gate';
import { openTableCore } from '../tables/open-table-core';
import { buildRefused, isRefused } from '../tables/refused';
import { createTurns } from '../turns/create-turns';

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

  const definition = defineOperation<null, ImpTransaction>({
    kind: 'finish-test-work',
    parseParams: () => null,
    steps: { finish: { onRestart: 'rerun', run: () => Promise.resolve({}) } },
  });

  const ids = buildTimeSortedIds();

  const runner = createImpdOperations({
    db: db.db,
    definitions: [definition],
    ids,
    storageGate: createStorageGate(),
    now: clock.now,
    pause: clock.sleep,
  });

  onTestFinished(runner.stop);

  const queueWork = (id: string) =>
    withImpTransaction(db.db, (trx, at) =>
      queueOperation(
        trx,
        definition,
        {
          targetId: id,
          parentId: null,
          principal: 'impd',
          params: null,
          retryKey: null,
          now: at,
        },
        ids,
      ),
    );

  return { ...db, clock, core, options, queueWork, runner };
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

test('it finishes each ready recovery in owner registration order', async () => {
  const ctx = await setupTest();
  const first = await seedImp(ctx, { name: 'willow' });
  const second = await seedImp(ctx, { name: 'alder', slot: 1, ip: '10.66.0.6' });

  const turns = createTurns(() => {});
  const seen: string[] = [];
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();

  onTestFinished(() => gate.resolve());

  const owner = ctx.core.openClaims({
    feature: 'first',
    recover: async (imp) => {
      seen.push(imp.name);
      started.resolve();

      await gate.promise;

      seen.push('first finished');
    },
  });

  const later = ctx.core.openClaims({
    feature: 'second',
    recover: (imp) => {
      seen.push(imp.name);

      return Promise.resolve();
    },
  });

  for (const [imp, claim] of [
    [first, owner],
    [second, later],
  ] as const) {
    await turns.withImp(imp.id, () =>
      turns.withRecord(imp, async (held) => {
        const result = await ctx.core.transact((trx) =>
          ctx.core.imps.claimImp(trx, held, 'impd', {
            token: claim.buildToken(imp.name),
            ownerMay: 'keep',
            isHidden: false,
            refusal: buildRefused('MOVING', 'The imp is held.'),
          }),
        );

        invariant(!isRefused(result));
      }),
    );
  }

  const recovery = ctx.core.recoverClaims(ctx.options);

  await started.promise;

  const before = [...seen];

  gate.resolve();

  await recovery;

  expect({ before, seen }).toStrictEqual({
    before: ['willow'],
    seen: ['willow', 'first finished', 'alder'],
  });
});

test('it defers a claim with open stored work until that work finishes', async () => {
  const ctx = await setupTest();
  const imp = await seedImp(ctx);

  await seedImpClaim(ctx, imp.id);

  const work = await ctx.queueWork(imp.id);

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

  await ctx.runner.run(work.operationId);

  await waitFor(() => expect(seen).toStrictEqual(['leaving/t1']));
});

test('it recovers an imp whose work finished even while a ready callback is hung', async () => {
  const ctx = await setupTest();
  const first = await seedImp(ctx, { name: 'alder' });
  const second = await seedImp(ctx, { name: 'willow', slot: 1, ip: '10.66.0.6' });

  await seedImpClaim(ctx, first.id);
  await seedImpClaim(ctx, second.id);

  const work = await ctx.queueWork(second.id);

  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const seen: string[] = [];

  onTestFinished(() => gate.resolve());

  ctx.core.openClaims({
    feature: 'moves',
    recover: async (imp) => {
      seen.push(imp.name);

      if (imp.id === first.id) {
        entered.resolve();

        await gate.promise;
      }
    },
  });

  const startup = ctx.core.recoverClaims(ctx.options);

  await entered.promise;

  ctx.clock.advance(30_000);

  await startup;

  expect(seen).toStrictEqual(['alder']);

  await ctx.runner.run(work.operationId);

  await waitFor(() => expect(seen).toStrictEqual(['alder', 'willow']), { timeoutMs: 500 });

  gate.resolve();
});

test('it defers a later callback when its imp gets stored work after startup opens', async () => {
  const ctx = await setupTest();
  const first = await seedImp(ctx, { name: 'alder' });
  const second = await seedImp(ctx, { name: 'birch', slot: 1, ip: '10.66.0.6' });
  const third = await seedImp(ctx, { name: 'willow', slot: 2, ip: '10.66.0.10' });

  await seedImpClaim(ctx, first.id);
  await seedImpClaim(ctx, second.id);
  await seedImpClaim(ctx, third.id);

  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const seen: string[] = [];

  onTestFinished(() => gate.resolve());

  ctx.core.openClaims({
    feature: 'moves',
    recover: async (imp) => {
      seen.push(imp.name);

      if (imp.id === first.id) {
        entered.resolve();

        await gate.promise;
      }

      if (imp.id === third.id) {
        ready.resolve();
      }
    },
  });

  const startup = ctx.core.recoverClaims(ctx.options);

  await entered.promise;

  ctx.clock.advance(30_000);

  await startup;

  const work = await ctx.queueWork(second.id);

  gate.resolve();

  await ready.promise;

  expect(seen).toStrictEqual(['alder', 'willow']);

  await ctx.runner.run(work.operationId);

  await waitFor(() => expect(seen).toStrictEqual(['alder', 'willow', 'birch']));
});

test('it recovers a newly deferred claim while the earlier ready callback stays hung', async () => {
  const ctx = await setupTest();
  const first = await seedImp(ctx, { name: 'alder' });
  const second = await seedImp(ctx, { name: 'willow', slot: 1, ip: '10.66.0.6' });

  await seedImpClaim(ctx, first.id);
  await seedImpClaim(ctx, second.id);

  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  const seen: string[] = [];

  onTestFinished(() => gate.resolve());

  ctx.core.openClaims({
    feature: 'moves',
    recover: async (imp) => {
      seen.push(imp.name);

      if (imp.id === first.id) {
        entered.resolve();

        await gate.promise;
      }
    },
  });

  const startup = ctx.core.recoverClaims({
    ...ctx.options,
    readBusy: async () => {
      const busy = await ctx.options.readBusy();

      if (busy.has(second.id)) {
        waiting.resolve();
      }

      return busy;
    },
  });

  await entered.promise;

  ctx.clock.advance(30_000);

  await startup;

  const work = await ctx.queueWork(second.id);

  await waiting.promise;

  await ctx.runner.run(work.operationId);

  await waitFor(() => expect(seen).toStrictEqual(['alder', 'willow']));

  gate.resolve();
});
