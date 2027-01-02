import { expect, onTestFinished, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { waitForOperation } from '@impz/client';
import { readOperationsOfKind } from '@impz/durable';
import { runCommand } from '@impz/process-bun';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { ImpdError } from '../../platform/errors/impd-error';
import { readBrokenInvariants } from '../../test-utils/core/read-broken-invariants';
import { requireAnswer } from '../../test-utils/core/require-answer';
import { waitForFreeSlots } from '../../test-utils/core/wait-for-free-slots';
import { buildOperationKiller } from '../../test-utils/platform/build-operation-killer';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';
import { listSlotLeases } from '../life/leases/list-slot-leases';
import { listImps } from '../rows/list-imps';
import { toCreateParams } from './to-create-params';

async function setupTest(options: TestImpdOptions = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, options);

  await ctx.createTestImage('ubuntu');

  return ctx;
}

test.each(
  (['before-commit', 'after-commit'] as const).flatMap((moment) =>
    (['disk', 'boot', 'finish'] as const).flatMap((name) =>
      (['running', 'succeeded'] as const).map((state) => ({ moment, name, state })),
    ),
  ),
)('it finishes a create that was cut $moment of its $name as $state', async (point) => {
  const cut = buildOperationKiller({
    moment: point.moment,
    stopAt: 1,
    step: { kind: 'imp.new', name: point.name, state: point.state },
  });

  const ctx = await setupTest({ wrapDatabase: cut.wrap });

  const request = { name: 'web', retryKey: 'web-create' };

  const created = await ctx.client.imps.startCreate(request);

  await cut.stopped;

  await ctx.restartImpd();

  const retried = await ctx.client.imps.startCreate(request);
  const ended = await waitForOperation(ctx.client, retried.id);
  const imps = await listImps(ctx.db);
  const broken = await readBrokenInvariants(ctx, true);

  expect({
    operation: [ended.id, ended.impID, ended.state],
    steps: ended.steps.map((step) => [step.name, step.state]),
    imps: imps.map((imp) => [imp.id, imp.state]),
    broken,
  }).toStrictEqual({
    operation: [created.id, created.impID, 'succeeded'],
    steps: [
      ['disk', 'succeeded'],
      ['boot', 'succeeded'],
      ['finish', 'succeeded'],
    ],
    imps: [[created.impID ?? '', 'running']],
    broken: [],
  });
});

test('it makes an imp that starts stopped, with its disk and no VM', async () => {
  const ctx = await setupTest();
  const image = await ctx.images.readImage('ubuntu');

  invariant(image, 'The setup made the image.');

  const answer = await ctx.impd.copyWork.creates.runCreate({
    params: toCreateParams({ name: 'web' }),
    principal: null,
    start: 'stopped',
    readInput: () => Promise.resolve({ name: 'web', image }),
  });

  const created = requireAnswer(answer);

  const [imp] = await listImps(ctx.db);
  const operations = await readOperationsOfKind(ctx.db, 'imp.new');
  const broken = await readBrokenInvariants(ctx, true);

  expect(imp).toMatchObject({ id: created.id, state: 'stopped', awakeMs: 0, awakeSince: null });
  expect(existsSync(ctx.storage.resolveImpPaths(created.id).disk)).toBeTrue();

  expect({ operations: operations.map((operation) => operation.state), broken }).toStrictEqual({
    operations: ['succeeded'],
    broken: [],
  });
});

test('it cancels a create whose caller left before the imp was stored', async () => {
  const ctx = await setupTest();

  const caller = new AbortController();

  const image = await ctx.images.readImage('ubuntu');

  invariant(image, 'The setup made the image.');

  const ended = await toSettledResult(
    ctx.impd.copyWork.creates.runCreate({
      params: toCreateParams({ name: 'web' }),
      principal: null,
      signal: caller.signal,
      readInput: () => {
        caller.abort(new Error('the caller left'));

        return Promise.resolve({ name: 'web', image });
      },
    }),
  );

  const operations = await readOperationsOfKind(ctx.db, 'imp.new');
  const imps = await listImps(ctx.db);
  const leases = await listSlotLeases(ctx.db);
  const broken = await readBrokenInvariants(ctx, true);

  expect({
    ended,
    operations: operations.map((operation) => operation.state),
    imps,
    leases,
    broken,
  }).toStrictEqual({
    ended: { status: 'rejected', reason: new Error('the caller left') },
    operations: ['cancelled'],
    imps: [],
    leases: [],
    broken: [],
  });
});

test('it leaves no imp, claim or retry key when the first commit is cut', async () => {
  const cut = buildOperationKiller({
    moment: 'before-commit',
    stopAt: 1,
    step: { kind: 'imp.new', name: 'disk', state: 'queued' },
  });

  const ctx = await setupTest({ wrapDatabase: cut.wrap });

  const request = { name: 'web', retryKey: 'web-create' };

  await Promise.race([cut.stopped, ctx.client.imps.startCreate(request)]);

  const left = await Promise.all([
    listImps(ctx.db),
    listSlotLeases(ctx.db),
    readOperationsOfKind(ctx.db, 'imp.new'),
  ]);

  await ctx.restartImpd();

  const created = await ctx.client.imps.startCreate(request);
  const ended = await waitForOperation(ctx.client, created.id);
  const broken = await readBrokenInvariants(ctx, true);

  expect({ left, state: ended.state, broken }).toStrictEqual({
    left: [[], [], []],
    state: 'succeeded',
    broken: [],
  });
});

test.each([
  {
    at: 'after its disk step failed',
    cut: {
      moment: 'after-commit',
      stopAt: 1,
      step: { kind: 'imp.new', name: 'disk', state: 'failed' },
    },
  },
  { at: 'before its row goes', cut: { moment: 'before-commit', stopAt: 2, table: 'imps' } },
  { at: 'after its row goes', cut: { moment: 'after-commit', stopAt: 2, table: 'imps' } },
] as const)('it removes the imp of a failed create that was cut $at', async (point) => {
  const clones = { count: 0 };
  const cut = buildOperationKiller(point.cut);

  const ctx = await setupTest({
    wrapDatabase: cut.wrap,
    cloneDisk: () => {
      clones.count += 1;

      return Promise.reject(new Error('the disk went bad'));
    },
  });

  const created = await ctx.client.imps.startCreate({ name: 'web' });

  await cut.stopped;

  await ctx.restartImpd();

  const ended = await toSettledResult(waitForOperation(ctx.client, created.id));
  const operation = await ctx.client.operations.get({ id: created.id });
  const imps = await listImps(ctx.db);
  const broken = await readBrokenInvariants(ctx, true);

  expect({
    wait: ended.status,
    operation: [operation.state, operation.error],
    imps,
    broken,
    clones: clones.count,
  }).toStrictEqual({
    wait: 'rejected',
    operation: ['failed', { code: 'CREATE_FAILED', message: 'the disk went bad' }],
    imps: [],
    broken: [],
    clones: 1,
  });

  await waitForFreeSlots(ctx.db);
});

test.each([
  { at: 'once its imp is in error', cut: { table: 'imps', stopAt: 4 } },
  {
    at: 'before its last step starts',
    cut: { step: { kind: 'imp.new', name: 'boot', state: 'succeeded' }, stopAt: 1 },
  },
  {
    at: 'in its last step',
    cut: { step: { kind: 'imp.new', name: 'finish', state: 'running' }, stopAt: 1 },
  },
] as const)("it keeps the boot's own error code when a failed create is cut $at", async (point) => {
  const cut = buildOperationKiller({ ...point.cut, moment: 'after-commit' });

  const ctx = await setupTest({
    wrapDatabase: cut.wrap,
    boundaries: {
      host: {
        memoryLimit: {
          setGuestMib: () => {
            throw new ImpdError('PRECONDITION_FAILED', { message: 'the host lacks a device' });
          },
        },
      },
    },
  });

  const created = await ctx.client.imps.startCreate({ name: 'web' });

  await cut.stopped;

  const cutAt = await listImps(ctx.db);

  await ctx.restartImpd();

  await toSettledResult(waitForOperation(ctx.client, created.id));

  const operation = await ctx.client.operations.get({ id: created.id });
  const imp = await ctx.client.imps.get({ name: 'web' });

  expect({
    cutAt: cutAt.map((row) => row.state),
    operation: [operation.state, operation.error],
    imp: [imp.state, imp.error],
  }).toStrictEqual({
    cutAt: ['error'],
    operation: ['failed', { code: 'PRECONDITION_FAILED', message: 'the host lacks a device' }],
    imp: ['error', 'the host lacks a device'],
  });
});

test.each([
  { ends: 'finishes', disk: 'succeeded', stopAt: 2, state: 'succeeded', left: ['oak', 'web'] },
  { ends: 'undoes', disk: 'failed', stopAt: 1, state: 'failed', left: ['oak'] },
] as const)(
  "it $ends a cut create beside a VM on another imp's socket that will not die",
  async (row) => {
    const cut = buildOperationKiller({
      moment: 'after-commit',
      stopAt: row.stopAt,
      step: { kind: 'imp.new', name: 'disk', state: row.disk },
    });

    const copies = { count: 0 };

    const ctx = await setupTest({
      wrapDatabase: cut.wrap,
      cloneDisk: async (source, target) => {
        copies.count += 1;

        if (row.disk === 'failed' && copies.count === 2) {
          throw new Error('the disk went bad');
        }

        await copyFile(source, target);
      },
    });

    const oak = await ctx.client.imps.startCreate({ name: 'oak' });

    await waitForOperation(ctx.client, oak.id);

    await ctx.client.imps.stop({ name: 'oak' });

    const created = await ctx.client.imps.startCreate({ name: 'web' });

    await cut.stopped;

    const stray = ctx.fake.spawnOrphan({
      paths: buildTestVmPaths(ctx.dataDir, oak.impID ?? ''),
      owner: { uid: null, cgroup: null },
    });

    await ctx.restartImpd();

    await toSettledResult(waitForOperation(ctx.client, created.id));

    const operation = await ctx.client.operations.get({ id: created.id });
    const imps = await listImps(ctx.db);

    expect({
      state: operation.state,
      parked: ctx.impd.governed.operations.listParked(),
      left: imps.map((imp) => imp.name).toSorted((first, second) => first.localeCompare(second)),
      isStrayAlive: ctx.fake.alive.has(stray),
    }).toStrictEqual({ state: row.state, parked: [], left: [...row.left], isStrayAlive: true });
  },
);

test('it stops the VM of a cut boot before it replaces the disk', async () => {
  const cut = buildOperationKiller({
    moment: 'after-commit',
    stopAt: 1,
    step: { kind: 'vm.boot', name: 'waitForGuest', state: 'succeeded' },
  });

  const alive: { count?: () => number } = {};
  const removals: number[] = [];

  const ctx = await setupTest({
    wrapDatabase: cut.wrap,
    createStorage: (dataDir) => {
      const storage = createXfsBackend({
        dataDir,
        run: runCommand,
        now: Date.now,
        cloneFile: copyFile,
      });

      return {
        ...storage,
        removeImpDisk: (id, kept) => {
          removals.push(alive.count?.() ?? -1);

          return storage.removeImpDisk(id, kept);
        },
      };
    },
  });

  const created = await ctx.client.imps.startCreate({ name: 'web' });

  await cut.stopped;

  const booted = ctx.fake.alive.size;

  alive.count = () => ctx.fake.alive.size;

  await ctx.restartImpd();

  const ended = await waitForOperation(ctx.client, created.id);

  invariant(booted === 1);

  expect({ removals, state: ended.state, alive: ctx.fake.alive.size }).toStrictEqual({
    removals: [0],
    state: 'succeeded',
    alive: 1,
  });
});
