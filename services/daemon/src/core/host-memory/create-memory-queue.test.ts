import { expect, onTestFinished, test } from 'bun:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { waitForOperation } from '@impz/client';
import { readOperation, readOperationsOfKind } from '@impz/durable';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { toSettledResult } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { buildOperationKiller } from '../../test-utils/platform/build-operation-killer';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { WAKE_KIND } from '../life/load/wake-params';
import { readImpById } from '../rows/list-imps';
import { withImpTransaction } from '../rows/with-imp-transaction';
import { writeImpFact } from '../state/write-imp-fact';
import { runInTransaction } from '../tables/require-outside-transaction';
import { createMemoryQueue } from './create-memory-queue';

async function setupTest(options: Parameters<typeof startTestImpd>[1] = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, {
    env: {
      IMP_RAM_BUDGET_MIB: '1360',
      IMP_BOOT_RESERVE_PERCENT: '100',
      IMP_DEFAULT_MEMORY_MIB: '256',
    },
    ...options,
  });

  await ctx.createTestImage('ubuntu');

  return ctx;
}

test('it runs work on victims outside the requesting operation', async () => {
  const operation = new AsyncLocalStorage<string>();

  const queue = createMemoryQueue();
  const calls: (string | undefined)[] = [];

  await operation.run('create', async () => {
    await queue.run('foreground', async () => {
      calls.push(operation.getStore());

      await Promise.resolve();

      calls.push(operation.getStore());
    });

    calls.push(operation.getStore());
  });

  expect(calls).toStrictEqual([undefined, undefined, 'create']);
});

test('it rejects a nested grant from work at the head of the queue', async () => {
  const queue = createMemoryQueue();

  await expect(
    queue.run('foreground', () => queue.run('foreground', () => Promise.resolve('nested'))),
  ).rejects.toThrow('nested memory grant');
});

test('it cancels a queued grant while a victim sleep holds the queue', async () => {
  const queue = createMemoryQueue();
  const sleep = Promise.withResolvers<void>();

  const cancelled = new AbortController();

  const ran: string[] = [];
  const outcome = { cancelled: false };

  onTestFinished(() => {
    sleep.resolve();
  });

  const victim = queue.run('foreground', () => sleep.promise);

  const waitForCancellation = async () => {
    const result = await toSettledResult(
      queue.run(
        'foreground',
        () => {
          ran.push('cancelled');

          return Promise.resolve();
        },
        cancelled.signal,
      ),
    );

    outcome.cancelled = result.status === 'rejected';
  };

  const waiting = waitForCancellation();

  const next = queue.run('foreground', () => {
    ran.push('next');

    return Promise.resolve();
  });

  cancelled.abort(new Error('cancelled'));

  await waitFor(
    () => {
      expect(outcome.cancelled).toBeTrue();
    },
    { timeoutMs: 150 },
  );

  expect(ran).toBeEmpty();

  sleep.resolve();

  await Promise.allSettled([victim, waiting, next]);

  expect(ran).toStrictEqual(['next']);
});

test('it refuses to enter admission inside a transaction', async () => {
  const queue = createMemoryQueue();
  const work = runInTransaction({}, () => queue.run('foreground', () => Promise.resolve()));

  await expect(work).rejects.toThrow('would wait for this transaction');
});

test('it keeps the reservation when a stopped fact rolls back', async () => {
  const ctx = await setupTest();
  const created = await createReadyImp(ctx.client, { name: 'birch', memoryMib: 512 });
  const imp = await readImpById(ctx.db, created.id);

  invariant(imp);

  await expect(
    withImpTransaction(ctx.db, async (trx, at) => {
      await writeImpFact(trx, {
        id: imp.id,
        at,
        fact: { kind: 'stopped', expected: imp },
      });

      throw new Error('rollback');
    }),
  ).rejects.toThrow('rollback');

  const usage = await ctx.client.system.info();

  expect([usage.ramUsedMib, usage.ramReservedMib]).toStrictEqual([300, 212]);
});

test('it admits two competing boots without waiting on a held victim or returning a sleep operation', async () => {
  const ctx = await setupTest();

  const logs = captureImpdLogs();

  const busy = await createReadyImp(ctx.client, { name: 'willow' });
  const first = await createReadyImp(ctx.client, { name: 'hazel' });
  const second = await createReadyImp(ctx.client, { name: 'birch' });

  const release = Promise.withResolvers<void>();
  const sleep = ctx.fake.hold('sleep');

  onTestFinished(() => {
    release.resolve();
    sleep.release();
  });

  const holding = ctx.imps.withImp({ id: busy.id, by: 'impd' }, () => release.promise);

  await waitFor(() => {
    expect(ctx.imps.isImpBusy(busy.id)).toBeTrue();
  });

  // Each guest uses 300 MiB. Neither 512 MiB boot fits until another idle imp sleeps.
  const left = await ctx.client.imps.startCreate({ name: 'alder', memoryMib: 512 });

  await sleep.reached;

  const right = await ctx.client.imps.startCreate({ name: 'pine', memoryMib: 512 });

  await waitFor(async () => {
    const pending = await readOperation(ctx.db, right.id);

    expect(pending?.currentStep).toBe('boot');
  });

  sleep.release();

  const completed = await Promise.all([
    waitForOperation(ctx.client, left.id),
    waitForOperation(ctx.client, right.id),
  ]);

  expect(completed).toMatchObject([
    { id: left.id, kind: 'imp.create', state: 'succeeded', impID: left.impID },
    { id: right.id, kind: 'imp.create', state: 'succeeded', impID: right.impID },
  ]);

  const slept = await readOperationsOfKind(ctx.db, 'vm.sleep');
  const kept = await readImpById(ctx.db, busy.id);

  expect(slept).toHaveLength(2);
  expect(new Set(slept.map((work) => work.targetId))).toStrictEqual(new Set([first.id, second.id]));
  expect(slept.every((work) => work.parentId === null && work.state === 'succeeded')).toBeTrue();
  expect(kept?.state).toBe('running');
  expect(ctx.imps.isImpBusy(busy.id)).toBeTrue();
  expect(logs.join('\n')).not.toContain('nested wait');

  release.resolve();

  await holding;
});

test.each([
  { kind: 'start', before: 'stop' },
  { kind: 'wake', before: 'sleep' },
] as const)(
  "it answers a $kind with its own imp, and keeps the other imp's sleep apart",
  async (row) => {
    const ctx = await setupTest({
      env: {
        IMP_RAM_BUDGET_MIB: '500',
        IMP_DEFAULT_MEMORY_MIB: '256',
        IMP_BOOT_RESERVE_PERCENT: '100',
      },
    });

    const first = await createReadyImp(ctx.client, { name: 'hazel' });

    await ctx.client.imps[row.before]({ name: 'hazel' });

    const second = await createReadyImp(ctx.client, { name: 'birch' });
    const answer = await ctx.client.imps[row.kind]({ name: 'hazel' });
    const victim = await readImpById(ctx.db, second.id);
    const work = await readOperationsOfKind(ctx.db, 'vm.sleep');

    const slept = work.filter((operation) => operation.targetId === second.id);

    expect({ id: answer.id, state: answer.state, victim: victim?.state }).toStrictEqual({
      id: first.id,
      state: 'running',
      victim: 'sleeping',
    });

    expect(slept.map((operation) => operation.parentId)).toStrictEqual([null]);
  },
);

test.each([
  { kind: 'start', before: 'stop' },
  { kind: 'wake', before: 'sleep' },
] as const)("it lets a $kind and a wake make room by sleeping each other's imps", async (row) => {
  const ctx = await setupTest({
    env: {
      IMP_RAM_BUDGET_MIB: '500',
      IMP_DEFAULT_MEMORY_MIB: '256',
      IMP_BOOT_RESERVE_PERCENT: '100',
    },
  });

  const first = await createReadyImp(ctx.client, { name: 'hazel' });

  await ctx.client.imps[row.before]({ name: 'hazel' });

  const second = await createReadyImp(ctx.client, { name: 'birch' });
  const started = await ctx.client.imps[row.kind]({ name: 'hazel' });
  const woken = await ctx.client.imps.wake({ name: 'birch' });
  const imps = await ctx.client.imps.list();
  const sleeps = await readOperationsOfKind(ctx.db, 'vm.sleep');

  expect({
    answers: [started, woken].map((imp) => [imp.id, imp.state]),
    states: Object.fromEntries(imps.map((imp) => [imp.name, imp.state])),
    lastSleeps: sleeps.slice(-2).map((work) => [work.targetId, work.state]),
  }).toStrictEqual({
    answers: [
      [first.id, 'running'],
      [second.id, 'running'],
    ],
    states: { birch: 'running', hazel: 'sleeping' },
    lastSleeps: [
      [second.id, 'succeeded'],
      [first.id, 'succeeded'],
    ],
  });
});

test('it answers two wakes that need each other’s memory at once, and lets neither wait for the other', async () => {
  const ctx = await setupTest({
    env: {
      IMP_RAM_BUDGET_MIB: '500',
      IMP_DEFAULT_MEMORY_MIB: '256',
      IMP_BOOT_RESERVE_PERCENT: '100',
    },
  });

  await createReadyImp(ctx.client, { name: 'hazel' });

  await ctx.client.imps.sleep({ name: 'hazel' });

  await createReadyImp(ctx.client, { name: 'birch' });

  const sleep = ctx.fake.hold('sleep');
  const wake = ctx.fake.hold('wake');

  onTestFinished(() => {
    sleep.release();
    wake.release();
  });

  const hazel = ctx.client.imps.wake({ name: 'hazel' });

  // hazel's wake is putting birch to sleep when birch asks to wake
  await sleep.reached;

  const birch = toSettledResult(ctx.client.imps.wake({ name: 'birch' }));

  sleep.release();

  await wake.reached;

  // hazel's wake holds hazel, which is the only imp whose sleep would make room
  const refused = await birch;

  wake.release();

  const first = await hazel;
  const second = await ctx.client.imps.wake({ name: 'birch' });
  const left = await ctx.client.imps.get({ name: 'hazel' });

  expect({
    refused,
    first: first.state,
    second: second.state,
    left: left.state,
  }).toStrictEqual({
    refused: {
      status: 'rejected',
      reason: expect.objectContaining({ code: 'RAM_BUDGET_EXCEEDED' }),
    },
    first: 'running',
    second: 'running',
    left: 'sleeping',
  });
});

test('it throws when a beforeStop hook starts another imp under a grant', async () => {
  const wake: { run?: () => Promise<unknown>; outcome?: PromiseSettledResult<unknown> } = {};

  const ctx = await setupTest({
    boundaries: {
      stopParts: [
        {
          name: 'starter',
          hooks: {
            beforeStop: async (imp) => {
              if (imp.name === 'maple' && wake.run !== undefined) {
                wake.outcome = await toSettledResult(wake.run());
              }

              return null;
            },
          },
        },
      ],
    },
  });

  const asleep = await createReadyImp(ctx.client, { name: 'pine' });

  await ctx.client.imps.sleep({ name: 'pine' });

  const victim = await createReadyImp(ctx.client, { name: 'maple' });

  await createReadyImp(ctx.client, { name: 'oak', memoryMib: 512 });

  wake.run = () => ctx.imps.wakeImp({ id: asleep.id, by: 'impd' });

  const started = await ctx.client.imps.startCreate({ name: 'alder', memoryMib: 768 });

  await waitForOperation(ctx.client, started.id);

  const pine = await readImpById(ctx.db, asleep.id);
  const maple = await readImpById(ctx.db, victim.id);

  expect({ outcome: wake.outcome, states: [pine?.state, maple?.state] }).toMatchObject({
    outcome: { status: 'rejected', reason: { message: expect.stringContaining('nested') } },
    states: ['sleeping', 'sleeping'],
  });
});

test('it answers DISK_FULL when the imps in the way have no disk to sleep to', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'oak', memoryMib: 1024 });

  await ctx.client.imps.stop({ name: 'oak' });

  await createReadyImp(ctx.client, { name: 'hazel' });
  await createReadyImp(ctx.client, { name: 'birch' });

  // The disk keeps 5 GiB in reserve, so 100 MiB are left for a snapshot.
  ctx.diskUsage.usedBytes = 95 * 1024 ** 3 - 100 * 1024 ** 2;
  ctx.diskUsage.availableBytes = 5 * 1024 ** 3 + 100 * 1024 ** 2;

  await expect(ctx.client.imps.start({ name: 'oak' })).rejects.toMatchObject({ code: 'DISK_FULL' });

  const imps = await ctx.client.imps.list();

  expect(new Map(imps.map((imp) => [imp.name, imp.state]))).toStrictEqual(
    new Map([
      ['oak', 'stopped'],
      ['hazel', 'running'],
      ['birch', 'running'],
    ]),
  );
});

test('it counts every VM that runs before cut work asks for memory', async () => {
  const cut = buildOperationKiller({
    moment: 'after-commit',
    stopAt: 1,
    step: { kind: WAKE_KIND, name: 'launch', state: 'running' },
  });

  const ctx = await setupTest({ wrapDatabase: cut.wrap });
  const imp = await createReadyImp(ctx.client, { name: 'ash', memoryMib: 256 });

  await ctx.client.imps.sleep({ name: 'ash' });
  await Promise.race([cut.stopped, ctx.client.imps.wake({ name: 'ash' })]);

  // The wake fits the budget alone. It doesn't fit beside this VM, which no row and no work names.
  ctx.fake.spawnOrphan({ paths: buildTestVmPaths(ctx.dataDir, 'ghost'), vmId: 'v_ghost' });

  await ctx.restartImpd(undefined, { env: { IMP_RAM_BUDGET_MIB: '500' } });

  const kept = await readImpById(ctx.db, imp.id);

  expect(cut.countWrites()).toBe(1);
  expect(kept).toMatchObject({ state: 'sleeping', vmId: null });
});

test('it refuses a recovered create instead of evicting a running peer', async () => {
  const cut = buildOperationKiller({
    moment: 'after-commit',
    stopAt: 2,
    step: { kind: 'imp.new', name: 'boot', state: 'running' },
  });

  const ctx = await setupTest({ wrapDatabase: cut.wrap });
  const peer = await createReadyImp(ctx.client, { name: 'pine' });
  const request = await ctx.client.imps.startCreate({ name: 'ash', memoryMib: 512 });

  await cut.stopped;

  await ctx.restartImpd(undefined, { env: { IMP_RAM_BUDGET_MIB: '600' } });

  const ended = await waitFor(async () => {
    const work = await readOperation(ctx.db, request.id);

    expect(work?.endedAt).toBeNumber();

    return work;
  });

  expect(ended?.state).toBe('failed');

  const kept = await readImpById(ctx.db, peer.id);
  const sleeps = await readOperationsOfKind(ctx.db, 'vm.sleep');

  expect(kept?.state).toBe('running');
  expect(sleeps).toBeEmpty();
});

test('it leaves the restored disk stopped when recovery would need to sleep another guest', async () => {
  const cut = buildOperationKiller({
    moment: 'after-commit',
    stopAt: 1,
    step: { kind: 'imp.restore', name: 'boot', state: 'running' },
  });

  const ctx = await setupTest({ wrapDatabase: cut.wrap });
  const peer = await createReadyImp(ctx.client, { name: 'aspen', memoryMib: 256 });
  const imp = await createReadyImp(ctx.client, { name: 'sequoia', memoryMib: 512 });
  const checkpoint = await ctx.client.checkpoints.create({ name: imp.name });

  await Promise.race([
    cut.stopped,
    ctx.client.checkpoints.restore({ name: imp.name, checkpoint: checkpoint.id }),
  ]);

  expect(cut.countWrites()).toBe(1);

  await ctx.restartImpd(undefined, { env: { IMP_RAM_BUDGET_MIB: '600' } });

  await waitFor(async () => {
    const work = await readOperationsOfKind(ctx.db, 'imp.restore');

    expect(work).toMatchObject([{ state: 'succeeded', targetId: imp.id }]);
  });

  const kept = await readImpById(ctx.db, peer.id);
  const stopped = await readImpById(ctx.db, imp.id);
  const sleeps = await readOperationsOfKind(ctx.db, 'vm.sleep');

  expect(stopped).toMatchObject({ state: 'stopped', vmId: null });
  expect(kept?.state).toBe('running');
  expect(sleeps).toBeEmpty();
});

test('it leaves the watchdog replacement stopped when recovery would need to sleep another guest', async () => {
  const cut = buildOperationKiller({
    moment: 'after-commit',
    stopAt: 1,
    step: { kind: 'imp.restart', name: 'boot', state: 'running' },
  });

  const ctx = await setupTest({
    wrapDatabase: cut.wrap,
    frozenClockMs: Date.UTC(2026, 6, 1),
    env: {
      IMP_RAM_BUDGET_MIB: '1360',
      IMP_BOOT_RESERVE_PERCENT: '100',
      IMP_WATCHDOG_ACTION: 'restart',
      IMP_WATCHDOG_TIMEOUT_S: '10',
    },
  });

  const peer = await createReadyImp(ctx.client, { name: 'aspen', memoryMib: 256 });
  const imp = await createReadyImp(ctx.client, { name: 'sequoia', memoryMib: 512 });
  const original = await readImpById(ctx.db, imp.id);

  const watchdog = ctx.impd.watchdog;

  invariant(original && watchdog);

  watchdog.follow({ ...original, vmID: original.vmId }, { kind: 'silent' });
  ctx.advance(11_000);
  ctx.fake.queue('agentReady', 'fail', 'fail');
  watchdog.follow({ ...original, vmID: original.vmId }, { kind: 'silent' });

  await Promise.race([cut.stopped, watchdog.settle()]);

  expect(cut.countWrites()).toBe(1);

  await ctx.restartImpd(undefined, { env: { IMP_RAM_BUDGET_MIB: '600' } });

  await waitFor(async () => {
    const work = await readOperationsOfKind(ctx.db, 'imp.restart');

    expect(work).toMatchObject([{ state: 'succeeded', targetId: imp.id }]);
  });

  const kept = await readImpById(ctx.db, peer.id);
  const stopped = await readImpById(ctx.db, imp.id);
  const sleeps = await readOperationsOfKind(ctx.db, 'vm.sleep');

  expect(stopped).toMatchObject({ state: 'stopped', vmId: null });
  expect(kept?.state).toBe('running');
  expect(sleeps).toBeEmpty();
});
