import { expect, onTestFinished, test } from 'bun:test';
import { queueOperation, readOperationsOfKind } from '@impz/durable';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { buildCatalogStop } from '../../../test-utils/platform/build-catalog-stop';
import { buildOperationKiller } from '../../../test-utils/platform/build-operation-killer';
import { readLoggedEvents } from '../../../test-utils/platform/read-logged-events';
import { seedImpClaim } from '../../../test-utils/platform/seed-imp-claim';
import { waitForInterruption } from '../../../test-utils/platform/wait-for-interruption';
import { buildTestVmPaths } from '../../../test-utils/vm/build-test-vm-paths';
import { readImpById } from '../../rows/list-imps';
import { withImpTransaction } from '../../rows/with-imp-transaction';
import { createStoredStops } from './create-stored-stops';
import type { StopPart } from './types';

async function setupTest(options: Parameters<typeof startTestImpd>[1] = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const catalog = buildCatalogStop(() => harness.impd.tableCore);

  const harness = await startTestImpd(stack, {
    frozenClockMs: Date.UTC(2026, 5, 1),
    ...options,
    boundaries: {
      ...options.boundaries,
      get stopParts() {
        return [catalog, ...(options.boundaries?.stopParts ?? [])];
      },
    },
  });

  await harness.createTestImage('ubuntu');

  const name = 'rowan';

  const imp = await createReadyImp(harness.client, { name });
  const head = await harness.db.log.readHead();

  const read = async (kind = 'imp.stop') => {
    const [work] = await readOperationsOfKind(harness.db, kind);
    const row = await readImpById(harness.db, imp.id);
    const events = await readLoggedEvents(harness.db, head);

    return {
      work,
      row,
      catalog: row?.labels['catalog'],
      changes: events.flatMap((event) => (event.ev === 'ImpChanged' ? [event.reason] : [])),
    };
  };

  return Object.assign(harness, { name, imp, read });
}

test('it commits a claimed imp’s forced sleep and catalog write after a restart', async () => {
  const killer = buildOperationKiller({
    moment: 'before-commit',
    stopAt: 1,
    step: { kind: 'vm.forced-sleep', name: 'commitMemory', state: 'succeeded' },
  });

  const ctx = await setupTest({ wrapDatabase: killer.wrap });

  const sleeping = ctx.client.imps.sleep({ name: ctx.name, force: true });

  ignoreRejection(sleeping, 'the next daemon finishes the forced sleep');

  await Promise.race([killer.stopped, sleeping]);

  const cut = await ctx.read('vm.forced-sleep');

  expect({ work: cut.work?.state, catalog: cut.catalog }).toStrictEqual({
    work: 'running',
    catalog: undefined,
  });

  await seedImpClaim(ctx, ctx.imp.id);

  await ctx.restartImpd();

  const done = await ctx.read('vm.forced-sleep');

  expect({
    work: done.work?.state,
    state: done.row?.state,
    catalog: done.catalog,
    claim: done.row?.claim?.ownerMay,
  }).toStrictEqual({
    work: 'succeeded',
    state: 'sleeping',
    catalog: 'recorded',
    claim: 'keep',
  });
});

test.each([
  {
    moment: 'before-commit',
    step: 'running',
    state: 'running',
    catalog: undefined,
    changes: [],
  },
  {
    moment: 'after-commit',
    step: 'succeeded',
    state: 'stopped',
    catalog: 'recorded',
    changes: ['stopped', 'updated'],
  },
] as const)(
  'it stores the forced stop with its rows once after an interruption $moment',
  async (row) => {
    const killer = buildOperationKiller({
      moment: row.moment,
      stopAt: 1,
      step: { kind: 'imp.stop', name: 'stop' },
    });

    const ctx = await setupTest({ wrapDatabase: killer.wrap });
    const before = await ctx.read();

    const stopping = ctx.client.imps.stop({ name: ctx.name, force: true });

    await waitForInterruption(killer.stopped, stopping);

    const cut = await ctx.read();

    expect(cut.work?.steps[0]?.state).toBe(row.step);

    expect(cut.work?.params).toStrictEqual({
      before: 'running',
      vmId: before.row?.vmId,
      notice: { to: 'stopped', how: 'forced', required: expect.arrayContaining(['stop-catalog']) },
    });

    expect(cut.row?.state).toBe(row.state);
    expect(cut.catalog).toBe(row.catalog);
    expect(cut.changes).toStrictEqual([...row.changes]);

    await ctx.restartImpd();
    await ctx.restartImpd();

    const done = await ctx.read();

    expect(done.work).toMatchObject({ id: cut.work?.id, state: 'succeeded', finalStep: 'stop' });

    expect(done.row).toMatchObject({
      state: 'stopped',
      vmId: null,
    });

    expect(done.catalog).toBe('recorded');
    expect(done.changes).toStrictEqual(['stopped', 'updated']);
  },
);

test.each([
  { command: 'stop', kind: 'imp.stop', state: 'stopped', event: 'stopped' },
  { command: 'sleep', kind: 'vm.forced-sleep', state: 'sleeping', event: 'slept' },
] as const)(
  'it parks a forced $command after three failed writes, then asks again after the VM is gone',
  async (row) => {
    const calls: number[] = [];
    const guests: unknown[] = [];
    let writable = false;

    const gate: StopPart = {
      name: 'catalog',
      hooks: {
        requiredStopRows: 'forced',
        beforeStop: (_imp, notice) => {
          guests.push(notice.guest);

          const pass = guests.length;

          return Promise.resolve(async () => {
            calls.push(pass);

            await Promise.resolve();

            invariant(writable, 'catalog busy');
          });
        },
      },
    };

    const ctx = await setupTest({ boundaries: { stopParts: [gate] } });
    const first = await ctx.read(row.kind);

    await expect(
      ctx.client.imps[row.command]({ name: ctx.name, force: true }),
    ).rejects.toMatchObject({ code: 'PARKED' });

    const parked = await ctx.read(row.kind);

    expect(calls).toStrictEqual([1, 2, 3]);
    expect(guests.slice(1)).toStrictEqual([null, null]);
    expect(parked.work?.state).toBe('running');
    expect(parked.row?.state).toBe('running');
    expect(parked.row?.vmId).toBe(first.row?.vmId);
    expect(parked.catalog).toBeUndefined();
    expect(parked.changes).toBeEmpty();
    expect(ctx.fake.alive.size).toBe(0);

    await expect(ctx.client.imps.start({ name: ctx.name })).rejects.toMatchObject({
      code: 'PARKED',
      data: { operationID: parked.work?.id },
    });

    writable = true;

    ctx.advance(60_000);

    await waitFor(async () => {
      const finished = await ctx.read(row.kind);

      expect(finished.work?.state).toBe('succeeded');
    });

    const done = await ctx.read(row.kind);

    expect(done.row?.state).toBe(row.state);
    expect(done.catalog).toBe('recorded');
    expect(done.changes).toStrictEqual([row.event, 'updated']);
    expect(calls).toStrictEqual([1, 2, 3, 4]);
  },
);

test('it retains the names of silent required hooks after restart and finishes only when every part returns', async () => {
  const slots: StopPart[] = [
    {
      name: 'catalog',
      hooks: { requiredStopRows: 'forced', beforeStop: () => Promise.resolve(null) },
    },
  ];

  const ctx = await setupTest({ boundaries: { stopParts: slots } });

  await expect(ctx.client.imps.stop({ name: ctx.name, force: true })).rejects.toMatchObject({
    code: 'PARKED',
  });

  slots.pop();

  await ctx.restartImpd();

  const paused = await ctx.read();

  expect(paused.work?.params).toMatchObject({
    notice: { required: expect.arrayContaining(['stop-catalog', 'catalog']) },
  });

  expect(paused.work?.state).toBe('running');
  expect(paused.changes).toBeEmpty();
  expect(paused.catalog).toBeUndefined();

  const fulfilled: string[] = [];

  const write = () => {
    fulfilled.push('catalog');

    return Promise.resolve();
  };

  slots.push({
    name: 'catalog',
    hooks: {
      requiredStopRows: 'forced',
      beforeStop: () => Promise.resolve(write),
    },
  });

  await ctx.restartImpd();

  const done = await ctx.read();

  expect(done.work?.state).toBe('succeeded');
  expect(fulfilled).toStrictEqual(['catalog']);
  expect(done.changes).toStrictEqual(['stopped', 'updated']);
});

test('it keeps a survivor named without recording the stop and lets another stop finish', async () => {
  const ctx = await setupTest();
  const first = await ctx.read();

  ctx.fake.queue('stop', 'fail');

  await expect(ctx.client.imps.stop({ name: ctx.name, force: true })).rejects.toMatchObject({
    code: 'VM_ALIVE',
  });

  const survivor = await ctx.read();

  expect(survivor.work).toMatchObject({ state: 'failed', error: { code: 'VM_ALIVE' } });
  expect(survivor.row).toMatchObject({ state: 'error', vmId: first.row?.vmId });
  expect(survivor.catalog).toBe(first.catalog);

  const stopped = await ctx.client.imps.stop({ name: ctx.name, force: true });

  expect(stopped.state).toBe('stopped');

  const done = await ctx.read();

  expect(done.catalog).toBe('recorded');
});

test('it accepts cancellation before the final stop starts and records nothing in the catalog', async () => {
  const ctx = await setupTest();
  const first = await ctx.read();

  invariant(first.row);

  const vmId = first.row.vmId;
  const ids = buildTimeSortedIds();
  const runner = ctx.impd.governed.operations;

  const stops = createStoredStops({
    db: ctx.db,
    ids,
    readParts: () => ctx.impd.parts,
    startTimer: () => () => {},
    findRunner: () => runner,
    observeStop: () => Promise.reject(new Error('A queued stop reaches no VM.')),
    readGuest: () => Promise.reject(new Error('A queued stop reaches no guest.')),
  });

  const queued = await withImpTransaction(ctx.db, (trx, now) =>
    queueOperation(
      trx,
      stops.definition,
      {
        principal: 'impd',
        targetId: ctx.imp.id,
        parentId: null,
        retryKey: null,
        now,
        params: {
          before: 'running',
          vmId,
          notice: { how: 'forced', to: 'stopped', required: ['stop-catalog'] },
        },
      },
      ids,
    ),
  );

  const answer = await runner.cancel(queued.operationId);

  expect(answer).toBeUndefined();

  await ctx.restartImpd();

  const done = await ctx.read();

  expect(done.work?.state).toBe('cancelled');
  expect(done.row?.state).toBe('running');
  expect(done.catalog).toBeUndefined();
  expect(done.changes).toStrictEqual(['adopted']);
});

test('it refuses late cancellation and refuses concurrent starts until the stop completes', async () => {
  const ctx = await setupTest();

  const gate = ctx.fake.hold('stop');

  onTestFinished(gate.release);

  const stopping = ctx.client.imps.stop({ name: ctx.name, force: true });

  await gate.reached;

  const [work] = await readOperationsOfKind(ctx.db, 'imp.stop');

  invariant(work);

  const answer = await ctx.impd.governed.operations.cancel(work.id);

  expect(answer).toBe('TOO_LATE');

  const starting = ctx.client.imps.start({ name: ctx.name });

  gate.release();

  const stopped = await stopping;
  const started = await starting;

  expect([stopped.state, started.state]).toStrictEqual(['stopped', 'running']);
});

test.each([
  { command: 'stop', kind: 'imp.stop', state: 'stopped', event: 'stopped' },
  { command: 'sleep', kind: 'vm.forced-sleep', state: 'sleeping', event: 'slept' },
] as const)(
  'it rolls back a forced $command after a real SQLite catalog write failure, and completes it at startup',
  async (row) => {
    const ctx = await setupTest();

    ctx.db.sqlite.run(
      "CREATE TRIGGER refuse_release BEFORE UPDATE OF labels ON imps WHEN json_extract(new.labels, '$.catalog') = 'recorded' BEGIN SELECT RAISE(ABORT,'event failed'); END",
    );

    await expect(
      ctx.client.imps[row.command]({ name: ctx.name, force: true }),
    ).rejects.toMatchObject({ code: 'PARKED' });

    const cut = await ctx.read(row.kind);

    expect(cut.work?.state).toBe('running');
    expect(cut.changes).toBeEmpty();
    expect(cut.catalog).toBeUndefined();
    expect(cut.row?.state).toBe('running');

    ctx.db.sqlite.run('DROP TRIGGER refuse_release');

    await ctx.restartImpd();
    await ctx.restartImpd();

    const done = await ctx.read(row.kind);

    expect(done.work).toMatchObject({ id: cut.work?.id, state: 'succeeded' });
    expect(done.row?.state).toBe(row.state);
    expect(done.catalog).toBe('recorded');
    expect(done.changes).toStrictEqual([row.event, 'updated']);
  },
);

test('it leaves an imp untouched when a stop hook refuses and keeps an already stopped imp out of the queue', async () => {
  const ctx = await setupTest({
    boundaries: {
      stopParts: [
        {
          name: 'approval',
          hooks: { beforeStop: () => Promise.resolve(new Error('Work is active.')) },
        },
      ],
    },
  });

  await expect(ctx.client.imps.stop({ name: ctx.name })).rejects.toMatchObject({
    code: 'INTERNAL_SERVER_ERROR',
  });

  const refused = await ctx.read();

  expect(refused.work).toBeUndefined();
  expect(refused.row?.state).toBe('running');

  await ctx.client.imps.stop({ name: ctx.name, force: true });
  await ctx.client.imps.stop({ name: ctx.name, force: true });

  const work = await readOperationsOfKind(ctx.db, 'imp.stop');

  expect(work).toHaveLength(1);
});

test('it stops an imp whose optional hook never answers, when the stop is forced', async () => {
  const asked = Promise.withResolvers<void>();

  const ctx = await setupTest({
    boundaries: {
      stopParts: [
        {
          name: 'approval',
          hooks: {
            beforeStop: () => {
              asked.resolve();

              return new Promise(() => {});
            },
          },
        },
      ],
    },
  });

  const stopping = ctx.client.imps.stop({ name: ctx.name, force: true });

  await asked.promise;

  ctx.advance(10_000);

  await stopping;

  const done = await ctx.read();

  expect({ work: done.work?.state, state: done.row?.state, catalog: done.catalog }).toStrictEqual({
    work: 'succeeded',
    state: 'stopped',
    catalog: 'recorded',
  });
});

test('it refuses an asked stop whose hook never answers', async () => {
  const asked = Promise.withResolvers<void>();

  const ctx = await setupTest({
    boundaries: {
      stopParts: [
        {
          name: 'approval',
          hooks: {
            beforeStop: () => {
              asked.resolve();

              return new Promise(() => {});
            },
          },
        },
      ],
    },
  });

  const refused = expect(ctx.client.imps.stop({ name: ctx.name })).rejects.toMatchObject({
    code: 'INTERNAL_SERVER_ERROR',
  });

  await asked.promise;

  ctx.advance(10_000);

  await refused;

  const kept = await ctx.read();

  expect({ work: kept.work, state: kept.row?.state }).toStrictEqual({
    work: undefined,
    state: 'running',
  });
});

test.each(['queued', 'running'] as const)(
  'it finishes an interrupted %s stop when the VM still exists at startup',
  async (state) => {
    const killer = buildOperationKiller({
      moment: 'after-commit',
      stopAt: 1,
      step: { kind: 'imp.stop', name: 'stop', state },
    });

    const ids: (string | null)[] = [];

    const ctx = await setupTest({
      wrapDatabase: killer.wrap,
      boundaries: {
        stopParts: [
          {
            name: 'meter',
            hooks: {
              beforeStop: (_imp, notice) => {
                ids.push(notice.guest?.vmId ?? null);

                return Promise.resolve(null);
              },
            },
          },
        ],
      },
    });

    const stopping = ctx.client.imps.stop({ name: ctx.name, force: true });

    ignoreRejection(stopping, 'the daemon exits before the stop effect');

    await Promise.race([killer.stopped, stopping]);

    const cut = await ctx.read();

    expect(cut.work?.steps[0]?.state).toBe(state);

    invariant(typeof cut.row?.vmId === 'string');

    expect(ctx.fake.alive.size).toBe(1);

    await ctx.restartImpd();

    const done = await ctx.read();

    expect(done.row).toMatchObject({ state: 'stopped', vmId: null });
    expect(done.catalog).toBe('recorded');
    expect(done.changes).toStrictEqual(['stopped', 'updated']);
    expect(ids).toStrictEqual([cut.row.vmId, cut.row.vmId]);
    expect(ctx.fake.alive.size).toBe(0);
  },
);

test('it holds the imp through a caller disconnect and records its original principal', async () => {
  const ctx = await setupTest();

  const gate = ctx.fake.hold('stop');

  onTestFinished(gate.release);

  const controller = new AbortController();

  const stopping = ctx.client.imps.stop(
    { name: ctx.name, force: true },
    { signal: controller.signal },
  );

  ignoreRejection(stopping, 'the client disconnects during the stop');

  await gate.reached;

  controller.abort();

  const queued = await ctx.read();

  expect(queued.work?.principal).not.toBe('impd');

  const waking = ctx.client.imps.start({ name: ctx.name });

  gate.release();

  const running = await waking;
  const done = await ctx.read();

  expect(running.state).toBe('running');
  expect(done.work?.state).toBe('succeeded');
  expect(done.catalog).toBe('recorded');
});

test('it abandons a parked stop on removal', async () => {
  const ctx = await setupTest({
    boundaries: {
      stopParts: [
        {
          name: 'catalog',
          hooks: { requiredStopRows: 'forced', beforeStop: () => Promise.resolve(null) },
        },
      ],
    },
  });

  await expect(ctx.client.imps.stop({ name: ctx.name, force: true })).rejects.toMatchObject({
    code: 'PARKED',
  });

  await ctx.client.imps.remove({ name: ctx.name });

  const [operation] = await readOperationsOfKind(ctx.db, 'imp.stop');

  expect(operation).toMatchObject({ state: 'failed', error: { code: 'abandoned' } });

  const row = await readImpById(ctx.db, ctx.imp.id);

  expect(row).toBeUndefined();
});

test('it retains a proven stop when a new unidentified VM appears before a hook retries', async () => {
  const first = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  onTestFinished(() => {
    release.resolve();
  });

  const attempts: string[] = [];

  const writes = [
    async () => {
      attempts.push('blocked');
      first.resolve();

      await release.promise;

      throw new Error('meter not ready');
    },
    () => {
      attempts.push('released');

      return Promise.resolve();
    },
  ];

  const ctx = await setupTest({
    boundaries: {
      stopParts: [
        {
          name: 'meter',
          hooks: {
            requiredStopRows: 'forced',
            beforeStop: () => Promise.resolve(writes.shift() ?? null),
          },
        },
      ],
    },
  });

  const stopping = ctx.client.imps.stop({ name: ctx.name, force: true });

  await Promise.race([first.promise, stopping]);

  const other = ctx.fake.spawnOrphan({
    paths: buildTestVmPaths(ctx.dataDir, '018aa6be-74c0-746b-b382-ef9bbdd19d1c'),
    pidFile: false,
  });

  release.resolve();

  const stopped = await stopping;
  const done = await ctx.read();

  expect(stopped.state).toBe('stopped');
  expect(attempts).toStrictEqual(['blocked', 'released']);
  expect(done.changes).toStrictEqual(['stopped', 'updated']);
  expect(ctx.fake.alive.has(other)).toBeTrue();
});

test('it rejects a revoked forced sleep before storing work', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  onTestFinished(() => {
    release.resolve();
  });

  const ctx = await setupTest({
    boundaries: {
      stopParts: [
        {
          name: 'meter',
          hooks: {
            beforeStop: async () => {
              entered.resolve();

              await release.promise;

              return null;
            },
          },
        },
      ],
    },
  });

  const token = await ctx.client.tokens.create({ name: 'runner', scope: 'exec' });

  const client = ctx.buildClient(token.secret);
  const sleeping = client.imps.sleep({ name: ctx.name, force: true });

  await Promise.race([entered.promise, sleeping]);
  await ctx.client.tokens.remove({ name: 'runner' });

  release.resolve();

  await expect(sleeping).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const done = await ctx.read('vm.forced-sleep');

  expect(done.work).toBeUndefined();
  expect(done.row?.state).toBe('running');
  expect(done.catalog).toBeUndefined();
});

test('it keeps an accepted sleep and its principal when the caller is later revoked', async () => {
  const ctx = await setupTest();
  const token = await ctx.client.tokens.create({ name: 'worker', scope: 'exec' });

  const caller = ctx.impd.tokens.authenticate(token.secret);

  invariant(caller);

  const pause = ctx.fake.holdCall('writeMemory', 'before');

  onTestFinished(pause.release);

  const sleeping = ctx.buildClient(token.secret).imps.sleep({ name: ctx.name, force: true });

  await Promise.race([pause.reached, sleeping]);
  await ctx.client.tokens.remove({ name: 'worker' });

  pause.release();

  await Promise.allSettled([sleeping]);

  const done = await ctx.read('vm.forced-sleep');

  expect(done.row?.state).toBe('sleeping');
  expect(done.work?.principal).toBe(JSON.stringify([caller.id.iss, caller.id.sub]));
  expect(done.catalog).toBe('recorded');
});

test('it records a startup kernel fault when the stored stop precedes VM reconciliation', async () => {
  const killer = buildOperationKiller({
    moment: 'after-commit',
    stopAt: 1,
    step: { kind: 'imp.stop', name: 'stop', state: 'running' },
  });

  const owners = new Set<string>();

  const boot = '5a5a7c58-40ac-4d83-aeed-97c69bb64c36';

  const ctx = await setupTest({
    wrapDatabase: killer.wrap,
    boundaries: {
      imps: {
        kernelOops: {
          readFlag: () => (owners.size === 0 ? 'clear' : 'set'),
          isOopsed: () => owners.size > 0,
          readOopsSeenAt: (baseline) =>
            baseline === true && owners.size > 0 ? Date.UTC(2026, 5, 1, 1) : null,
          readCurrentBootId: () => boot,
          readOopsOwners: () => owners,
        },
      },
    },
  });

  const stopping = ctx.client.imps.stop({ name: ctx.name, force: true });

  ignoreRejection(stopping, 'a host kernel fault interrupts this stop');

  await Promise.race([killer.stopped, stopping]);

  const current = await ctx.read();

  expect(current.work?.steps.find((step) => step.name === 'stop')?.state).toBe('running');

  invariant(typeof current.row?.vmId === 'string');

  owners.add(current.row.vmId);
  ctx.fake.alive.clear();

  await ctx.restartImpd();

  const done = await ctx.read();

  expect(done.row).toMatchObject({
    state: 'stopped',
    vmId: null,
    hasOopsHold: true,
    oopsBootId: boot,
  });

  await expect(ctx.client.imps.start({ name: ctx.name })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
});
