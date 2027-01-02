import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, renameSync, rmSync, statSync, truncateSync } from 'node:fs';
import { queueOperation, readOperationsOfKind } from '@impz/durable';
import { runCommand } from '@impz/process-bun';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { buildKillPoints } from '../../../test-utils/platform/build-kill-points';
import { buildOperationKiller } from '../../../test-utils/platform/build-operation-killer';
import { readLoggedEvents } from '../../../test-utils/platform/read-logged-events';
import { waitForInterruption } from '../../../test-utils/platform/wait-for-interruption';
import { readSleepMeta } from '../../../test-utils/vm/read-sleep-meta';
import { readImpById } from '../../rows/list-imps';
import { withImpTransaction } from '../../rows/with-imp-transaction';
import { GROW_KIND, createGrowOperation } from './create-grow-operation';

async function setupTest(options: Parameters<typeof startTestImpd>[1] = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, { ...options, frozenClockMs: Date.UTC(2026, 3, 17) });

  await ctx.createTestImage('base');

  const name = 'hedge';

  const created = await createReadyImp(ctx.client, { name, diskMib: 1024 });

  const id = created.id;
  const disk = ctx.storage.resolveImpPaths(id).disk;

  const original = await readImpById(ctx.db, id);

  invariant(original);

  const head = await ctx.db.log.readHead();

  const resize = () => ctx.client.imps.resizeDisk({ name, diskMib: 2048 });

  const read = async () => {
    const work = await readOperationsOfKind(ctx.db, GROW_KIND);
    const row = await readImpById(ctx.db, id);

    invariant(row);

    const log = await readLoggedEvents(ctx.db, head);

    const resized = log.flatMap((event) =>
      event.ev === 'ImpChanged' && event.reason === 'resized' && event.imp.id === id
        ? [{ bytes: event.imp.diskBytes, pending: event.imp.isDiskGrowPending }]
        : [],
    );

    return { work, row, resized, bytes: statSync(disk).size };
  };

  const waitForEnd = () =>
    waitFor(async () => {
      const result = await read();

      expect(result.work.map((operation) => operation.state)).toStrictEqual(['succeeded']);

      return result;
    });

  return Object.assign(ctx, { id, name, disk, original, resize, read, waitForEnd });
}

test.each(
  (
    [
      { name: 'grow', state: 'queued' },
      { name: 'grow', state: 'running' },
      { name: 'grow', state: 'succeeded' },
      { name: 'fit', state: 'running' },
      { name: 'fit', state: 'succeeded' },
    ] as const
  ).flatMap((step) =>
    (['before-commit', 'after-commit'] as const).flatMap((moment) => {
      const trial = { ...step, moment };

      return step.state === 'queued'
        ? [{ ...trial, recovery: false }]
        : [
            { ...trial, recovery: false },
            { ...trial, recovery: true },
          ];
    }),
  ),
)(
  'it interrupts $name $state $moment during recovery $recovery and fits the same VM',
  async (row) => {
    const first = buildOperationKiller({
      step: { kind: GROW_KIND, name: 'grow', state: 'queued' },
      moment: 'after-commit',
      stopAt: 1,
    });

    const cut = buildOperationKiller({
      step: { kind: GROW_KIND, name: row.name, state: row.state },
      moment: row.moment,
      stopAt: 1,
    });

    let initial = row.recovery;

    const ctx = await setupTest({
      wrapDatabase: (db) => {
        if (initial) {
          return first.wrap(db);
        }

        if (!row.recovery) {
          return cut.wrap(db);
        }

        // Keep startup free to finish its unrelated transactions once the interrupted grow has stopped.
        return new Proxy(db, {
          get(target, key) {
            if (key === 'transaction') {
              return () => cut.wrap(target).transaction();
            }

            const value: unknown = Reflect.get(target, key, target);
            const bound: unknown = typeof value === 'function' ? value.bind(target) : value;

            return bound;
          },
        });
      },
    });

    const resizing = ctx.resize();

    if (initial) {
      await Promise.race([first.stopped, resizing]);

      initial = false;

      await ctx.restartImpd();
    }

    await Promise.race([cut.stopped, resizing]);

    expect(cut.countWrites()).toBe(1);

    const before = await ctx.read();

    const committed = row.moment === 'after-commit';
    const stored = row.state !== 'queued' || committed;
    const grew = row.name === 'fit' || row.state === 'succeeded';
    const recorded = row.name === 'fit' || (row.state === 'succeeded' && committed);
    const fitted = row.name === 'fit' && row.state === 'succeeded';
    const cleared = fitted && committed;
    const target = 2 * 1024 ** 3;
    const event = { bytes: target, pending: true };

    expect(before.work).toHaveLength(Number(stored));

    const fileBytes = grew ? target : ctx.original.diskBytes;

    expect(before.bytes).toBe(fileBytes);

    const rowBytes = recorded ? target : ctx.original.diskBytes;

    expect(before.row.diskBytes).toBe(rowBytes);
    expect(before.row.isDiskGrowPending).toBe(recorded && !cleared);

    const events = recorded ? [event] : [];

    expect(before.resized).toStrictEqual(events);
    expect(ctx.fake.grows).toHaveLength(Number(fitted));

    await ctx.restartImpd();

    if (!stored) {
      const undone = await ctx.read();

      expect(undone.work).toBeEmpty();
      expect(undone.row.diskBytes).toBe(ctx.original.diskBytes);
      expect(undone.bytes).toBe(ctx.original.diskBytes);
      expect(undone.resized).toBeEmpty();

      return;
    }

    const done = await ctx.waitForEnd();

    const [operation] = done.work;

    expect(operation).toMatchObject({
      id: before.work[0]?.id,
      targetId: ctx.id,
      finalStep: 'grow',
      params: { beforeBytes: ctx.original.diskBytes, targetBytes: target, vmId: ctx.original.vmId },
      steps: [
        { name: 'grow', state: 'succeeded' },
        { name: 'fit', state: 'succeeded' },
      ],
    });

    expect(operation?.principal).toContain('token:root');

    expect(done.row).toMatchObject({
      state: 'running',
      vmId: ctx.original.vmId,
      diskBytes: target,
      isDiskGrowPending: false,
    });

    expect(done.bytes).toBe(target);
    expect(done.resized).toStrictEqual([event]);

    const calls = fitted && !cleared ? 2 : 1;

    expect(ctx.fake.grows).toStrictEqual(
      Array.from({ length: calls }, () => ({ disk: ctx.disk, diskBytes: target })),
    );

    await ctx.restartImpd();

    const repeated = await ctx.read();

    expect(repeated.resized).toStrictEqual([event]);
    expect(repeated.work).toStrictEqual(done.work);
    expect(ctx.fake.grows).toHaveLength(calls);
  },
);

test.each(['before', 'after'] as const)(
  'it rechecks the file after interruption %s truncate',
  async (moment) => {
    const cut = buildKillPoints(
      (point) => point.kind === 'driver' && point.method === 'truncate' && point.moment === moment,
    );

    const ctx = await setupTest({
      wrapDatabase: cut.wrapDatabase,
      boundaries: {
        runCommand: (argv, options) => {
          const run = () => runCommand(argv, options);

          return argv[0] === 'truncate' && !cut.hasStopped()
            ? cut.wrapCall('truncate', run)
            : run();
        },
      },
    });

    cut.arm();

    await Promise.race([cut.stopped, ctx.resize()]);

    const interrupted = await ctx.read();

    expect(interrupted.work[0]?.steps[0]?.state).toBe('running');

    const initialSize = moment === 'before' ? ctx.original.diskBytes : 2 * 1024 ** 3;

    expect(interrupted.bytes).toBe(initialSize);
    expect(interrupted.row.diskBytes).toBe(ctx.original.diskBytes);
    expect(interrupted.resized).toBeEmpty();

    const bytes = (moment === 'after' ? 3 : 2) * 1024 ** 3;

    if (moment === 'after') {
      truncateSync(ctx.disk, bytes);

      ctx.diskUsage.usedBytes = 96 * 1024 ** 3;
      ctx.diskUsage.availableBytes = 4 * 1024 ** 3;
    }

    await ctx.restartImpd();

    const done = await ctx.waitForEnd();

    expect(done.bytes).toBe(bytes);
    expect(done.row).toMatchObject({ diskBytes: bytes, isDiskGrowPending: false });
    expect(done.resized).toStrictEqual([{ bytes, pending: true }]);
    expect(ctx.fake.grows).toStrictEqual([{ disk: ctx.disk, diskBytes: bytes }]);
  },
);

test('it keeps partial growth parked through startup until a retry reaches the original target', async () => {
  const partial = 1536 * 1024 ** 2;
  const target = 2 * 1024 ** 3;
  let failing = false;
  let attempts = 0;

  const ctx = await setupTest({
    boundaries: {
      runCommand: (argv, options) => {
        if (failing && argv[0] === 'truncate') {
          const path = argv.at(-1);

          invariant(path !== undefined);

          attempts += 1;

          truncateSync(path, partial);

          return Promise.reject(new Error('short write'));
        }

        return runCommand(argv, options);
      },
    },
  });

  failing = true;

  await expect(ctx.resize()).rejects.toMatchObject({ code: 'PARKED' });

  const first = await ctx.read();

  const [operation] = first.work;

  invariant(operation);

  expect(attempts).toBe(3);
  expect(first.bytes).toBe(partial);
  expect(first.row.diskBytes).toBe(ctx.original.diskBytes);
  expect(first.resized).toBeEmpty();

  await ctx.restartImpd();

  await waitFor(() => {
    expect(ctx.impd.governed.operations.readParked(operation.id)).not.toBeNull();
  });

  await expect(ctx.resize()).rejects.toMatchObject({
    code: 'PARKED',
    data: { operationID: operation.id },
  });

  const parked = await ctx.read();

  expect(attempts).toBe(6);
  expect(parked.bytes).toBe(partial);
  expect(parked.row.diskBytes).toBe(ctx.original.diskBytes);

  expect(parked.work[0]?.params).toMatchObject({
    beforeBytes: ctx.original.diskBytes,
    targetBytes: target,
  });

  expect(parked.resized).toBeEmpty();
  expect(ctx.fake.grows).toBeEmpty();

  failing = false;

  ctx.advance(60_000);

  const done = await ctx.waitForEnd();

  expect(done.work[0]?.id).toBe(operation.id);
  expect(done.bytes).toBe(target);
  expect(done.row).toMatchObject({ diskBytes: target, isDiskGrowPending: false });
  expect(done.resized).toStrictEqual([{ bytes: target, pending: true }]);
  expect(ctx.fake.grows).toStrictEqual([{ disk: ctx.disk, diskBytes: target }]);
});

test('it keeps sleeping memory and defers the recovered fit until wake', async () => {
  const cut = buildOperationKiller({
    step: { kind: GROW_KIND, name: 'grow', state: 'succeeded' },
    moment: 'after-commit',
    stopAt: 1,
  });

  const ctx = await setupTest({ wrapDatabase: cut.wrap });

  await ctx.client.imps.sleep({ name: ctx.name });

  const meta = await readSleepMeta(ctx.db, ctx.id);

  invariant(meta);

  const fits = ctx.filesystemGrows.length;

  await waitForInterruption(cut.stopped, ctx.resize());

  const bytes = 2 * 1024 ** 3;

  const interrupted = await ctx.read();

  expect(interrupted.resized).toStrictEqual([{ bytes, pending: true }]);

  await ctx.restartImpd();

  const done = await ctx.waitForEnd();

  expect(done.bytes).toBe(bytes);
  expect(done.row).toMatchObject({ state: 'sleeping', diskBytes: bytes, isDiskGrowPending: true });
  expect(ctx.filesystemGrows).toHaveLength(fits);
  expect(ctx.fake.grows).toBeEmpty();

  const saved = await readSleepMeta(ctx.db, ctx.id);

  expect(saved).toStrictEqual(meta);

  await ctx.client.imps.wake({ name: ctx.name });

  const awake = await ctx.read();

  expect(ctx.fake.grows).toStrictEqual([{ disk: ctx.disk, diskBytes: bytes }]);
  expect(awake.row.isDiskGrowPending).toBeFalse();
  expect(awake.resized).toStrictEqual([{ bytes, pending: true }]);
});

test.each(['before-commit', 'after-commit'] as const)(
  'it interrupts the stopped host fit %s and repeats only an uncommitted fit',
  async (moment) => {
    const cut = buildOperationKiller({
      step: { kind: GROW_KIND, name: 'fit', state: 'succeeded' },
      moment,
      stopAt: 1,
    });

    const ctx = await setupTest({ wrapDatabase: cut.wrap });

    await ctx.client.imps.stop({ name: ctx.name });

    const fits = ctx.filesystemGrows.length;

    await waitForInterruption(cut.stopped, ctx.resize());

    const before = await ctx.read();

    expect(before.row.isDiskGrowPending).toBe(moment === 'before-commit');
    expect(ctx.filesystemGrows.slice(fits)).toStrictEqual([ctx.disk]);

    await ctx.restartImpd();

    const done = await ctx.waitForEnd();

    const bytes = 2 * 1024 ** 3;

    expect(done.bytes).toBe(bytes);

    expect(done.row).toMatchObject({
      state: 'stopped',
      diskBytes: bytes,
      isDiskGrowPending: false,
    });

    expect(done.resized).toStrictEqual([{ bytes, pending: true }]);

    const expectedFits = moment === 'before-commit' ? [ctx.disk, ctx.disk] : [ctx.disk];

    expect(ctx.filesystemGrows.slice(fits)).toStrictEqual(expectedFits);
    expect(ctx.fake.grows).toBeEmpty();
  },
);

test.each(['die', 'fail'] as const)(
  'it keeps the guest fit failure %s without replaying it on restart',
  async (fault) => {
    const cut = buildOperationKiller({
      step: { kind: GROW_KIND, name: 'fit', state: 'succeeded' },
      moment: 'after-commit',
      stopAt: 1,
    });

    const ctx = await setupTest({ wrapDatabase: cut.wrap });

    let attempts = 0;

    ctx.fake.setPace((step) => {
      if (step === 'grow') {
        attempts += 1;
      }

      return Promise.resolve();
    });

    ctx.fake.queue('grow', fault);

    await Promise.race([cut.stopped, ctx.resize()]);

    expect(attempts).toBe(1);

    await ctx.restartImpd();

    const done = await ctx.waitForEnd();

    const bytes = 2 * 1024 ** 3;

    expect(done.bytes).toBe(bytes);
    expect(done.row).toMatchObject({ state: 'running', diskBytes: bytes, isDiskGrowPending: true });
    expect(done.resized).toStrictEqual([{ bytes, pending: true }]);

    const code = fault === 'die' ? 'AGENT_OUTDATED' : 'INTERNAL_SERVER_ERROR';

    expect(done.work[0]?.result).toMatchObject({ code });

    await ctx.resize();

    expect(attempts).toBe(1);
    expect(ctx.fake.grows).toBeEmpty();

    await ctx.client.imps.sleep({ name: ctx.name });
    await ctx.client.imps.wake({ name: ctx.name });

    const awake = await ctx.read();

    expect(awake.row.isDiskGrowPending).toBeFalse();
    expect(awake.resized).toStrictEqual(done.resized);
    expect(ctx.fake.grows).toStrictEqual([{ disk: ctx.disk, diskBytes: bytes }]);
  },
);

test.each(['before', 'after'] as const)(
  'it interrupts %s completing the operation without fitting the disk twice',
  async (moment) => {
    let commits = 0;

    const cut = buildKillPoints(
      (point) => point.kind === 'commit' && point.moment === moment && ++commits === 2,
    );

    const ctx = await setupTest({ wrapDatabase: cut.wrapDatabase });

    // After the guest call, the runner commits the fit and then ends the operation.
    ctx.fake.setPace((step) => {
      if (step === 'grow') {
        cut.arm();
      }

      return Promise.resolve();
    });

    await Promise.race([cut.stopped, ctx.resize()]);

    expect(cut.hasStopped()).toBeTrue();

    const before = await ctx.read();

    const state = moment === 'before' ? 'running' : 'succeeded';

    expect(before.work[0]?.state).toBe(state);
    expect(before.work[0]?.steps[1]?.state).toBe('succeeded');
    expect(before.row.isDiskGrowPending).toBeFalse();

    await ctx.restartImpd();

    const done = await ctx.waitForEnd();

    const bytes = 2 * 1024 ** 3;

    expect(done.bytes).toBe(bytes);
    expect(done.row.diskBytes).toBe(bytes);
    expect(done.resized).toStrictEqual([{ bytes, pending: true }]);
    expect(ctx.fake.grows).toStrictEqual([{ disk: ctx.disk, diskBytes: bytes }]);
  },
);

test('it cancels a queued resize before changing the disk', async () => {
  const ctx = await setupTest();

  const growth = createGrowOperation();

  const queued = await withImpTransaction(ctx.db, (trx, now) =>
    queueOperation(
      trx,
      growth.definition,
      {
        targetId: ctx.id,
        parentId: null,
        retryKey: null,
        principal: 'impd',
        now,
        params: {
          beforeBytes: ctx.original.diskBytes,
          targetBytes: 2 * 1024 ** 3,
          vmId: ctx.original.vmId,
        },
      },
      buildTimeSortedIds(),
    ),
  );

  const result = await ctx.impd.governed.operations.cancel(queued.operationId);

  expect(result).toBeUndefined();

  await ctx.restartImpd();

  await waitFor(async () => {
    const done = await ctx.read();

    expect(done.work[0]?.state).toBe('cancelled');
  });

  const done = await ctx.read();

  expect(done.resized).toBeEmpty();
  expect(done.bytes).toBe(ctx.original.diskBytes);
  expect(done.row.isDiskGrowPending).toBeFalse();
  expect(ctx.fake.grows).toBeEmpty();
});

test('it refuses cancellation once final growth begins and keeps the turn until fit', async () => {
  const ctx = await setupTest();

  const gate = ctx.fake.hold('grow');

  onTestFinished(gate.release);

  const request = ctx.resize();

  await Promise.race([gate.reached, request]);

  const active = await ctx.read();

  const [work] = active.work;

  invariant(work);

  expect(work.currentStep).toBe('fit');
  expect(active.row.isDiskGrowPending).toBeTrue();
  expect(active.resized).toHaveLength(1);

  const result = await ctx.impd.governed.operations.cancel(work.id);

  expect(result).toBe('TOO_LATE');

  const turn = await ctx.impd.imps.tryWithImp(ctx.id, () => Promise.resolve(null));

  expect(turn.ran).toBeFalse();

  gate.release();

  await request;

  const done = await ctx.read();

  expect(done.work[0]?.state).toBe('succeeded');
  expect(done.row.isDiskGrowPending).toBeFalse();
});

test.each(['grow', 'fit'])('it detects a sleeping disk lost after the %s commit', async (name) => {
  const cut = buildOperationKiller({
    step: { kind: GROW_KIND, name, state: 'succeeded' },
    moment: 'after-commit',
    stopAt: 1,
  });

  const ctx = await setupTest({ wrapDatabase: cut.wrap });

  await ctx.client.imps.sleep({ name: ctx.name });

  await waitForInterruption(cut.stopped, ctx.resize());

  const [interrupted] = await readOperationsOfKind(ctx.db, GROW_KIND);

  expect(interrupted?.steps.find((step) => step.name === name)?.state).toBe('succeeded');

  rmSync(ctx.disk);

  await ctx.restartImpd();

  await waitFor(async () => {
    const [work] = await readOperationsOfKind(ctx.db, GROW_KIND);

    expect(work?.state).toBe('succeeded');
    expect(work?.result).toMatchObject({ message: 'The disk is missing.' });
  });

  const row = await readImpById(ctx.db, ctx.id);

  expect(row).toMatchObject({
    state: 'error',
    error: 'The disk is missing.',
    diskBytes: 2 * 1024 ** 3,
  });

  expect(ctx.fake.grows).toBeEmpty();
});

test.each(['changed', 'unreadable'])(
  'it checks a %s stopped disk before recovering fit',
  async (condition) => {
    const cut = buildOperationKiller({
      step: { kind: GROW_KIND, name: 'grow', state: 'succeeded' },
      moment: 'after-commit',
      stopAt: 1,
    });

    const ctx = await setupTest({ wrapDatabase: cut.wrap });

    await ctx.client.imps.stop({ name: ctx.name });

    const previous = ctx.filesystemGrows.length;

    await waitForInterruption(cut.stopped, ctx.resize());

    const copy = `${ctx.disk}.saved`;

    if (condition === 'unreadable') {
      renameSync(ctx.disk, copy);
      mkdirSync(ctx.disk);
    } else {
      truncateSync(ctx.disk, 3 * 1024 ** 3);
    }

    await ctx.restartImpd();

    if (condition === 'unreadable') {
      await waitFor(() => {
        expect(ctx.impd.governed.operations.listParked()).toHaveLength(1);
      });

      const row = await readImpById(ctx.db, ctx.id);

      expect(row).toMatchObject({
        state: 'stopped',
        diskBytes: 2 * 1024 ** 3,
        isDiskGrowPending: true,
      });
    } else {
      const result = await ctx.waitForEnd();

      expect(result.row).toMatchObject({
        state: 'stopped',
        diskBytes: 3 * 1024 ** 3,
        isDiskGrowPending: true,
      });

      expect(result.resized).toHaveLength(1);
    }

    expect(ctx.filesystemGrows).toHaveLength(previous);
  },
);

test('it grows a disk restored after admission found no file', async () => {
  const cut = buildOperationKiller({
    step: { kind: GROW_KIND, name: 'grow', state: 'queued' },
    moment: 'after-commit',
    stopAt: 1,
  });

  const ctx = await setupTest({ wrapDatabase: cut.wrap });

  await ctx.client.imps.stop({ name: ctx.name });

  const copy = `${ctx.disk}.saved`;

  renameSync(ctx.disk, copy);

  await waitForInterruption(cut.stopped, ctx.resize());

  const [interrupted] = await readOperationsOfKind(ctx.db, GROW_KIND);

  expect(interrupted?.steps.find((step) => step.name === 'grow')?.state).toBe('queued');

  renameSync(copy, ctx.disk);

  await ctx.restartImpd();

  const done = await ctx.waitForEnd();

  expect(done.work[0]?.params).toMatchObject({ beforeBytes: null });
  expect(done.bytes).toBe(2 * 1024 ** 3);
  expect(done.resized).toHaveLength(1);
});

test.each([false, true])(
  'it records when a stopped disk was fitted with success %s',
  async (success) => {
    const clock: { advance?: () => void } = {};

    const ctx = await setupTest({
      growFilesystem: () => {
        clock.advance?.();

        return Promise.resolve(success);
      },
    });

    await ctx.client.imps.stop({ name: ctx.name });

    const start = ctx.now();

    clock.advance = () => {
      ctx.advance(100);
    };

    await ctx.resize();

    const done = await ctx.waitForEnd();

    expect(done.row.diskChangedAtMs).toBe(start + 100);
    expect(done.row.isDiskGrowPending).toBe(!success);
    expect(done.resized).toStrictEqual([{ bytes: 2 * 1024 ** 3, pending: true }]);
  },
);
