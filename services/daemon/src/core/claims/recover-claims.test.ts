import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { defineOperation, queueOperation } from '@impz/durable';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import { openSharedDatabase } from '@impz/testing/stand-in/platform/open-shared-database';
import { createBackgroundWork, toTagged } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import { readImpWorkIds } from '../../impd/read-imp-work-ids';
import { createImpdOperations } from '../../impd/register-reconcilers';
import type { ImpDatabase, ImpQueries } from '../../platform/db/open-database';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { requireLiveCredential } from '../../services/access/auth/require-live-credential';
import { seedImp } from '../../test-utils/platform/seed-imp';
import { seedImpClaim } from '../../test-utils/platform/seed-imp-claim';
import { writeImpFact } from '../state/write-imp-fact';
import { openTableCore } from '../tables/open-table-core';
import { buildRefused, isRefused } from '../tables/refused';
import type { ImpID } from '../tables/types';
import { createTurns } from '../turns/create-turns';

async function setupTest() {
  const clock = createFakeClock();

  const directory = await mkdtemp(join(tmpdir(), 'imp-claim-recovery-'));

  const path = join(directory, 'imp.db');

  const cleanup = new AsyncDisposableStack();

  onTestFinished(() => cleanup.disposeAsync());

  cleanup.defer(() => rm(directory, { recursive: true, force: true }));

  const openTestConnection = async () => {
    const connection = await openSharedDatabase(path, clock.now);

    cleanup.defer(() => connection.destroy());

    return connection;
  };

  const db = await openTestConnection();

  const stopping = new AbortController();

  const background = createBackgroundWork({
    onError: (error) => {
      throw error;
    },
  });

  cleanup.defer(async () => {
    stopping.abort();

    await background.stop(1000);
  });

  const tableOptions = {
    requireLiveCredential,
    columns: {},
    existing: [],
    reservedLabels: [],
    activity: { isBusy: () => false, uses: () => ({}) },
  };

  const openTestCore = (connection: ImpDatabase) => openTableCore(connection, tableOptions);

  const core = await openTestCore(db);

  const options = {
    clock,
    stopping: stopping.signal,
    background,
    readBusy: (queries: ImpQueries = db) => readImpWorkIds(queries),
  };

  const definition = defineOperation<null, ImpTransaction>({
    kind: 'finish-test-work',
    parseParams: () => null,
    steps: {
      finish: {
        onRestart: 'rerun',
        run: (step) => {
          const targetId = step.targetId;

          invariant(targetId !== null);

          return Promise.resolve({
            write: async (trx) => {
              const imp = await writeImpFact(trx, {
                id: targetId,
                at: clock.now(),
                fact: {
                  kind: 'booted',
                  vmID: 'vm-recovered',
                  bootID: null,
                  cause: 'start',
                  identityReset: false,
                  expected: { state: 'creating', vmId: null },
                  firecrackerVersion: 'v1.18.1',
                  detail: {},
                },
              });

              invariant(imp?.vmId === 'vm-recovered');
            },
          });
        },
      },
    },
  });

  const ids = buildTimeSortedIds();

  const createRunner = (connection: ImpDatabase) => {
    const runner = createImpdOperations({
      db: connection,
      definitions: [definition],
      ids,
      storageGate: { join: (run) => run() },
      now: clock.now,
      pause: clock.sleep,
    });

    cleanup.defer(runner.stop);

    return runner;
  };

  const queueWork = (id: string, connection: ImpDatabase = db) =>
    withImpTransaction(connection, (trx, at) =>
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

  const pauseDispatch = () => {
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let reads = 0;

    cleanup.defer(gate.resolve);

    return {
      entered: entered.promise,
      resume: gate.resolve,
      options: {
        ...options,
        readBusy: async (queries: ImpQueries = db) => {
          reads += 1;

          if (reads === 2) {
            entered.resolve();

            await gate.promise;
          }

          return options.readBusy(queries);
        },
      },
    };
  };

  return {
    db,
    clock,
    core,
    options,
    queueWork,
    runner: createRunner(db),
    openTestConnection,
    openTestCore,
    createRunner,
    pauseDispatch,
  };
}

test.each([
  { change: 'replaced', key: 'leaving/t2' },
  { change: 'ended', key: null },
])('it skips a claim $change during the dispatch check', async (scenario) => {
  const ctx = await setupTest();
  const imp = await seedImp(ctx);

  await seedImpClaim(ctx, imp.id);

  const connection = await ctx.openTestConnection();
  const writer = await ctx.openTestCore(connection);

  const owner = writer.openClaims({ feature: 'moves', recover: () => Promise.resolve() });
  const seen: string[] = [];

  ctx.core.openClaims({
    feature: 'moves',
    recover: (_imp, tokenKey) => {
      seen.push(tokenKey);

      return Promise.resolve();
    },
  });

  const paused = ctx.pauseDispatch();
  const recovered = ctx.core.recoverClaims(paused.options);

  await paused.entered;

  const changed = await writer.transact((trx) =>
    writer.imps.writeImp(
      trx,
      { id: toTagged<ImpID>(imp.id), by: 'impd', token: owner.buildToken('leaving/t1') },
      {
        claim:
          scenario.key === null
            ? null
            : {
                token: owner.buildToken(scenario.key),
                ownerMay: 'keep',
                isHidden: false,
                refusal: buildRefused('MOVING', 'The imp is held.'),
              },
      },
    ),
  );

  paused.resume();

  await recovered;

  expect({ refused: isRefused(changed), seen }).toStrictEqual({ refused: false, seen: [] });
});

test('it passes the imp state committed by work that finishes during the dispatch check', async () => {
  const ctx = await setupTest();
  const imp = await seedImp(ctx);

  await seedImpClaim(ctx, imp.id);

  const writer = await ctx.openTestConnection();

  const runner = ctx.createRunner(writer);
  const seen: { state: string; vmID: string | null; key: string; endedClaim: boolean }[] = [];

  const owner = ctx.core.openClaims({
    feature: 'moves',
    recover: async (current, key) => {
      const ended = await ctx.core.transact((trx) =>
        ctx.core.imps.writeImp(
          trx,
          { id: current.id, by: 'impd', token: owner.buildToken(key) },
          {
            claim: null,
          },
        ),
      );

      seen.push({ state: current.state, vmID: current.vmID, key, endedClaim: !isRefused(ended) });
    },
  });

  const paused = ctx.pauseDispatch();
  const recovered = ctx.core.recoverClaims(paused.options);

  await paused.entered;

  const work = await ctx.queueWork(imp.id, writer);

  await runner.run(work.operationId);

  paused.resume();

  await recovered;

  expect(seen).toStrictEqual([
    { state: 'running', vmID: 'vm-recovered', key: 'leaving/t1', endedClaim: true },
  ]);
});

test('it orders claim dispatch and renewal on one daemon connection', async () => {
  const ctx = await setupTest();
  const imp = await seedImp(ctx);

  await seedImpClaim(ctx, imp.id);

  const trace: string[] = [];
  const act = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<unknown>();

  onTestFinished(() => {
    act.resolve();
  });

  const owner = ctx.core.openClaims({
    feature: 'moves',
    recover: async (snapshot, key) => {
      trace.push(`recover ${key}`);

      await act.promise;

      const result = await ctx.core.transact((trx) =>
        ctx.core.imps.writeImp(
          trx,
          { id: snapshot.id, by: 'impd', token: owner.buildToken(key) },
          { claim: null },
        ),
      );

      finished.resolve(result);
    },
  });

  const paused = ctx.pauseDispatch();
  const startup = ctx.core.recoverClaims(paused.options);

  await paused.entered;

  ctx.clock.advance(30_000);

  await startup;

  const renewing = (async () => {
    const result = await ctx.core.transact((trx) =>
      ctx.core.imps.writeImp(
        trx,
        { id: toTagged<ImpID>(imp.id), by: 'impd', token: owner.buildToken('leaving/t1') },
        {
          claim: {
            token: owner.buildToken('leaving/t2'),
            ownerMay: 'keep',
            isHidden: false,
            refusal: buildRefused('MOVING', 'The imp is held.'),
          },
        },
      ),
    );

    trace.push('renewed');

    return result;
  })();

  await setImmediate();

  paused.resume();

  const renewed = await renewing;

  act.resolve();

  const action = await finished.promise;
  const [current] = await ctx.core.imps.listImps('all');

  expect({
    trace,
    renewed: !isRefused(renewed),
    action,
    key: current && owner.readKey(current),
  }).toStrictEqual({
    trace: ['recover leaving/t1', 'renewed'],
    renewed: true,
    action: buildRefused('CLAIM_CHANGED', 'Another claim now holds the imp.'),
    key: 'leaving/t2',
  });
});

test('it orders claim dispatch and stored work on one daemon connection', async () => {
  const ctx = await setupTest();
  const imp = await seedImp(ctx);

  await seedImpClaim(ctx, imp.id);

  const trace: string[] = [];
  const entered = Promise.withResolvers<void>();

  ctx.core.openClaims({
    feature: 'moves',
    recover: (snapshot) => {
      trace.push(`recover ${snapshot.state}`);
      entered.resolve();

      return Promise.resolve();
    },
  });

  const paused = ctx.pauseDispatch();
  const startup = ctx.core.recoverClaims(paused.options);

  await paused.entered;

  ctx.clock.advance(30_000);

  await startup;

  const working = (async () => {
    const work = await ctx.queueWork(imp.id);

    await ctx.runner.run(work.operationId);

    trace.push('work finished');
  })();

  await setImmediate();

  paused.resume();

  await Promise.all([working, entered.promise]);

  const [current] = await ctx.core.imps.listImps('all');

  expect({ trace, state: current?.state, vmID: current?.vmID }).toStrictEqual({
    trace: ['recover creating', 'work finished'],
    state: 'running',
    vmID: 'vm-recovered',
  });
});

test('it opens after the shared startup budget while recovery continues', async () => {
  const ctx = await setupTest();
  const imp = await seedImp(ctx);

  await seedImpClaim(ctx, imp.id);

  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const finished: string[] = [];

  onTestFinished(() => {
    gate.resolve();
  });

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

  await waitFor(() => {
    expect(finished).toStrictEqual(['leaving/t1']);
  });
});

test('it finishes each ready recovery in owner registration order', async () => {
  const ctx = await setupTest();
  const first = await seedImp(ctx, { name: 'willow' });
  const second = await seedImp(ctx, { name: 'alder', slot: 1, ip: '10.66.0.6' });

  const turns = createTurns(() => {});
  const seen: string[] = [];
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();

  onTestFinished(() => {
    gate.resolve();
  });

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

  await waitFor(() => {
    expect(seen).toStrictEqual(['leaving/t1']);
  });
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

  onTestFinished(() => {
    gate.resolve();
  });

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

  await waitFor(
    () => {
      expect(seen).toStrictEqual(['alder', 'willow']);
    },
    { timeoutMs: 500 },
  );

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

  onTestFinished(() => {
    gate.resolve();
  });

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

  await waitFor(() => {
    expect(seen).toStrictEqual(['alder', 'willow', 'birch']);
  });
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

  onTestFinished(() => {
    gate.resolve();
  });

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
    readBusy: async (queries) => {
      const busy = await ctx.options.readBusy(queries);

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

  await waitFor(() => {
    expect(seen).toStrictEqual(['alder', 'willow']);
  });

  gate.resolve();
});
