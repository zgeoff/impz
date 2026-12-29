import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readOperationsOfKind } from '@impz/durable';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection } from '@zgeoff/std';
import { updateEnv, waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { readImpByName } from '../../platform/db/list-imps';
import { observeImpWrites } from '../../platform/db/observe-imp-writes';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readImpEventsAfter } from '../../platform/db/read-imp-events-after';
import { getStubPid } from '../../test-utils/imps/get-stub-pid';
import { readBrokenInvariants } from '../../test-utils/imps/read-broken-invariants';
import { buildOperationKiller } from '../../test-utils/platform/build-operation-killer';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { readLoggedEvents } from '../../test-utils/platform/read-logged-events';
import { runSql } from '../../test-utils/platform/run-sql';
import { seedOperationParams } from '../../test-utils/platform/seed-operation-params';
import { buildStubCpuCgroups } from '../../test-utils/vm/build-stub-cpu-cgroups';
import { readSleepMeta } from '../../test-utils/vm/read-sleep-meta';
import { buildImpPaths } from '../storage/build-imp-paths';
import { baseLostFile } from './base-lost-file';
import { FORK_KIND, ForkParamsSchema } from './fork-params';

interface TestOptions {
  readonly frozenClockMs?: number;
  readonly wrapDatabase?: (db: ImpDatabase) => ImpDatabase;
  readonly env?: NodeJS.ProcessEnv;
  readonly readHugePagePool?: () => { totalMib: number; freeMib: number };
}

// An impd that forks memory, with the source of the fork on an agent that knows the new identity
async function setupTest(stack: AsyncDisposableStack, options: Readonly<TestOptions> = {}) {
  const kernelDir = mkdtempSync(join(tmpdir(), 'imp-source-'));

  stack.defer(() => {
    rmSync(kernelDir, { recursive: true, force: true });
  });

  const taint = join(kernelDir, 'taint');

  writeFileSync(taint, '0');

  const cgroups = buildStubCpuCgroups();

  const ctx = await startTestImpd(stack, {
    cgroups: cgroups.cgroups,
    kernelFiles: {
      taintPath: join(kernelDir, 'taint'),
      bootIdPath: join(kernelDir, 'boot'),
      kmsgPath: join(kernelDir, 'log'),
      pidNamespacePath: join(kernelDir, 'namespace'),
    },
    env: { ...options.env, IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true', IMP_MEMORY_FORKS: 'true' },
    ...(options.readHugePagePool !== undefined && { readHugePagePool: options.readHugePagePool }),
    ...(options.wrapDatabase !== undefined && { wrapDatabase: options.wrapDatabase }),
    ...(options.frozenClockMs !== undefined && { frozenClockMs: options.frozenClockMs }),
  });

  ctx.fake.agent.version = '0.22.0';

  await ctx.createTestImage('ubuntu');

  const readSource = async () => {
    const imp = await readImpByName(ctx.db, 'dev');

    invariant(imp);

    return imp;
  };

  return Object.assign(ctx, {
    cgroups,
    taint,
    readSource,
    interruptFork: async () => {
      const held = ctx.fake.hold('sleep');

      ignoreRejection(
        ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true }),
        'restart cuts the fork',
      );

      await held.reached;

      ctx.fake.queue('guestResume', 'fail', 'fail', 'fail');
      ctx.fake.queue('stop', 'fail', 'fail', 'fail');

      await ctx.restartImpd();
    },

    // a source that has slept and woken, so it tracks dirty pages
    createWokenDev: async () => {
      await createReadyImp(ctx.client, { name: 'dev' });

      await ctx.client.imps.sleep({ name: 'dev' });
      await ctx.client.imps.wake({ name: 'dev' });
    },
    forkDev: () => ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true }),
    snapshot: {
      sleep: () => ctx.client.imps.sleep({ name: 'dev' }),
      fork: () => ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true }),
    },
    readOperationHolders: async () => {
      const rows = await ctx.db
        .selectFrom('artifact_holders')
        .select('holder')
        .where('holder', 'like', 'operation:%')
        .execute();

      return rows.map((row) => row.holder);
    },
    readSourceVmState: async () => {
      const imp = await readImpByName(ctx.db, 'dev');

      invariant(imp?.vmId !== undefined && imp.vmId !== null);

      const pid = ctx.fake.findPid(imp.vmId);

      invariant(pid !== null);

      return ctx.fake.readState(pid);
    },
    readMarker: (impId: string) =>
      Bun.file(baseLostFile.buildPath(buildImpPaths(ctx.dataDir, impId).snapshotDir)).exists(),
  });
}

test('it remembers a deliberate stop across a restart before the sleep commits', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.createWokenDev();

  const commit = ctx.fake.holdCall('commitMemory', 'before');

  ignoreRejection(
    ctx.client.imps.sleep({ name: 'dev' }),
    'impd restarts before committing the sleep',
  );

  await commit.reached;

  writeFileSync(ctx.taint, '128');

  const restarting = ctx.restartImpd();

  commit.release();

  await restarting;

  const after = await ctx.readSource();

  expect([after.state, after.vmId, after.hasOopsHold]).toStrictEqual(['sleeping', null, false]);
});

test('it remembers a VM lost after writing its memory across a restart before the sleep commits', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.createWokenDev();

  const memory = ctx.fake.holdCall('writeMemory', 'after');
  const commit = ctx.fake.holdCall('commitMemory', 'before');

  ignoreRejection(
    ctx.client.imps.sleep({ name: 'dev' }),
    'impd restarts before committing the sleep',
  );

  await memory.reached;

  writeFileSync(ctx.taint, '128');

  ctx.fake.alive.clear();
  memory.release();

  await commit.reached;

  const restarting = ctx.restartImpd();

  commit.release();

  await restarting;

  const after = await ctx.readSource();

  expect([after.state, after.vmId, after.hasOopsHold]).toStrictEqual(['sleeping', null, true]);
});

test.each([
  { operation: 'fork', failure: 'die', held: true },
  { operation: 'fork', failure: 'fail', held: false },
  { operation: 'sleep', failure: 'die', held: true },
  { operation: 'sleep', failure: 'fail', held: false },
] as const)('it records the source after a failed $operation ($failure)', async (row) => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.createWokenDev();

  const memory = ctx.fake.hold('sleep');
  const attempt = ctx.snapshot[row.operation]();

  await memory.reached;

  writeFileSync(ctx.taint, '128');

  ctx.fake.queue('sleep', row.failure);
  ctx.fake.queue('guestResume', 'fail');
  memory.release();

  await expect(attempt).rejects.toThrow();

  const after = await ctx.readSource();

  expect([after.state, after.vmId, after.hasOopsHold]).toStrictEqual(['stopped', null, row.held]);
});

test.each(['sleep', 'fork'] as const)(
  'it holds a lost source when restarting during a %s',
  async (operation) => {
    await using stack = new AsyncDisposableStack();

    const ctx = await setupTest(stack);

    await ctx.createWokenDev();

    const source = await ctx.readSource();

    const memory = ctx.fake.hold('sleep');

    ignoreRejection(ctx.snapshot[operation](), 'impd restarts during the snapshot');

    await memory.reached;

    writeFileSync(ctx.taint, '128');

    ctx.fake.alive.delete(getStubPid(ctx.fake, source));

    await ctx.restartImpd();

    const after = await ctx.readSource();

    expect([after.state, after.vmId, after.hasOopsHold]).toStrictEqual(['stopped', null, true]);
  },
);

test.each(['sleep', 'fork'] as const)(
  'it allows a source stopped by recovery during a %s to restart',
  async (operation) => {
    await using stack = new AsyncDisposableStack();

    const ctx = await setupTest(stack);

    await ctx.createWokenDev();

    const memory = ctx.fake.hold('sleep');

    ignoreRejection(ctx.snapshot[operation](), 'impd restarts during the snapshot');

    await memory.reached;

    writeFileSync(ctx.taint, '128');

    ctx.fake.queue('guestResume', 'fail');

    await ctx.restartImpd();

    const after = await ctx.readSource();

    expect([after.state, after.vmId, after.hasOopsHold]).toStrictEqual(['stopped', null, false]);
  },
);

test('it runs every step of a fork and leaves no holder and an unpaused source', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.createWokenDev();
  await ctx.forkDev();

  const [operation] = await readOperationsOfKind(ctx.db, FORK_KIND);

  expect({
    steps: operation?.steps.map((step) => step.name),
    state: operation?.state,
    holders: await ctx.readOperationHolders(),
    vm: await ctx.readSourceVmState(),
  }).toStrictEqual({
    steps: [
      'checkMemory',
      'copyMemoryBase',
      'pause',
      'writeMemory',
      'cloneDisk',
      'resume',
      'commit',
    ],
    state: 'succeeded',
    holders: [],
    vm: 'Running',
  });
});

test('it lifts the memory limit of the source before a fork writes its memory', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.createWokenDev();

  const source = await ctx.readSource();

  const callsBefore = ctx.cgroups.calls.length;

  await ctx.forkDev();

  const calls = ctx.cgroups.calls.slice(callsBefore);

  expect(calls.filter((call) => /^(?:lift|limit) /u.test(call))).toStrictEqual([
    `lift ${source.id}`,
    `lift memory ${source.id}`,
    `limit ${source.id}`,
  ]);
});

test('it stamps a fork and the memory it commits with the clock impd was given', async () => {
  await using stack = new AsyncDisposableStack();

  const forkedAtMs = Date.UTC(2026, 2, 4, 5, 6, 7);

  const ctx = await setupTest(stack, { frozenClockMs: forkedAtMs });

  await ctx.createWokenDev();

  ctx.setClock(forkedAtMs + 90_000);

  await ctx.forkDev();

  const copy = await readImpByName(ctx.db, 'copy');

  invariant(copy);

  const copyMeta = await readSleepMeta(ctx.db, copy.id);

  expect({
    sleptAt: copy.sleptAt?.getTime(),
    copyCreatedAt: copyMeta?.createdAt,
  }).toStrictEqual({
    sleptAt: forkedAtMs + 90_000,
    copyCreatedAt: forkedAtMs + 90_000,
  });
});

test.each(
  (['before-commit', 'after-commit'] as const).flatMap((moment) =>
    Array.from({ length: 15 }, (_, index) => ({ moment, stop: index + 1 })),
  ),
)(
  'it leaves a fork that impd dies in at write $stop $moment whole or removed, with the source running',
  async (row) => {
    const baseline = buildOperationKiller({
      stopAt: Number.MAX_SAFE_INTEGER,
      moment: 'after-commit',
    });

    await using baselineStack = new AsyncDisposableStack();

    const baselineCtx = await setupTest(baselineStack, { wrapDatabase: baseline.wrap });

    await baselineCtx.createWokenDev();

    const setupWrites = baseline.countWrites();

    await baselineCtx.forkDev();

    const forkWrites = baseline.countWrites() - setupWrites;

    await using stack = new AsyncDisposableStack();

    const killer = buildOperationKiller({ stopAt: setupWrites + row.stop, moment: row.moment });

    const ctx = await setupTest(stack, { wrapDatabase: killer.wrap });

    await ctx.createWokenDev();

    const source = await ctx.readSource();

    const forking = Promise.allSettled([ctx.forkDev()]);

    const ended = await Promise.race([
      killer.stopped.then(() => 'cut' as const),
      forking.then(() => 'finished' as const),
    ]);

    await ctx.restartImpd();

    const [operation] = await readOperationsOfKind(ctx.db, FORK_KIND);
    const copy = await readImpByName(ctx.db, 'copy');

    const hasWriteBegun = operation?.steps.some(
      (step) => step.name === 'writeMemory' && step.state !== 'queued',
    );

    const sourceAfter = await ctx.readSource();
    const hasMarker = await ctx.readMarker(source.id);

    expect({
      forkWrites,
      ended,
      source: sourceAfter.state,
      vm: await ctx.readSourceVmState(),
      isGrouped: ctx.cgroups.readGroup(source.id) !== null,

      // a restart leaves the fork whole, or no row of it, even when impd died before the operation
      // was queued
      copy: copy?.state ?? 'none',

      // the marker comes before the transaction that starts the write, which a death can roll back
      isMarkerLost: hasWriteBegun === true && !hasMarker,
      isMarkerUnexplained: hasMarker && hasWriteBegun !== true && row.moment === 'after-commit',
      holders: await ctx.readOperationHolders(),
      broken: await readBrokenInvariants(ctx, true),
    }).toStrictEqual({
      forkWrites: 15,
      ended: 'cut',
      source: 'running',
      vm: 'Running',
      isGrouped: true,
      copy: expect.stringMatching(/^(?:none|sleeping)$/u),
      isMarkerLost: false,
      isMarkerUnexplained: false,
      holders: [],
      broken: [],
    });
  },
);

test('it leaves the creating row of a fork to its operation on the restart that replays it', async () => {
  const baseline = buildOperationKiller({
    stopAt: Number.MAX_SAFE_INTEGER,
    moment: 'after-commit',
  });

  await using baselineStack = new AsyncDisposableStack();

  const baselineCtx = await setupTest(baselineStack, { wrapDatabase: baseline.wrap });

  await baselineCtx.createWokenDev();

  const setupWrites = baseline.countWrites();

  await using stack = new AsyncDisposableStack();

  const killer = buildOperationKiller({ stopAt: setupWrites + 3, moment: 'after-commit' });

  const ctx = await setupTest(stack, { wrapDatabase: killer.wrap });

  await ctx.createWokenDev();

  ignoreRejection(
    ctx.forkDev(),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await killer.stopped;

  const [cut] = await readOperationsOfKind(ctx.db, FORK_KIND);

  invariant(cut);

  await seedOperationParams(ctx.db, cut.id, ForkParamsSchema.parse(cut.params));

  await ctx.restartImpd();

  const [recovered] = await readOperationsOfKind(ctx.db, FORK_KIND);
  const copy = await readImpByName(ctx.db, 'copy');

  expect({
    operation: recovered?.state,
    copy: copy?.state ?? 'none',
    broken: await readBrokenInvariants(ctx, true),
  }).toStrictEqual({
    operation: 'succeeded',
    copy: 'sleeping',
    broken: [],
  });
});

test('it keeps the same VM parked through two restarts when a fork undo can neither resume nor stop it', async () => {
  const baseline = buildOperationKiller({
    stopAt: Number.MAX_SAFE_INTEGER,
    moment: 'after-commit',
  });

  await using baselineStack = new AsyncDisposableStack();

  const baselineCtx = await setupTest(baselineStack, { wrapDatabase: baseline.wrap });

  await baselineCtx.createWokenDev();

  const setupWrites = baseline.countWrites();

  await using stack = new AsyncDisposableStack();

  // the cut falls in the write that fails the snapshot, so the restart undoes the fork
  const killer = buildOperationKiller({ stopAt: setupWrites + 7, moment: 'after-commit' });

  const ctx = await setupTest(stack, { wrapDatabase: killer.wrap });

  await ctx.createWokenDev();

  const source = await ctx.readSource();

  ctx.fake.queue('guestResume', 'fail', 'fail', 'fail', 'fail', 'fail', 'fail');
  ctx.fake.queue('stop', 'fail', 'fail', 'fail', 'fail', 'fail', 'fail');

  ignoreRejection(
    ctx.forkDev(),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await killer.stopped;

  await ctx.restartImpd();
  await ctx.restartImpd();

  const recovered = await ctx.readSource();
  const [operation] = await readOperationsOfKind(ctx.db, FORK_KIND);

  invariant(operation);

  const seen = await ctx.client.operations.get({ id: operation.id });
  const phase = await ctx.readSourceVmState();

  expect({
    state: recovered.state,
    vmId: recovered.vmId,
    phase,
    stored: operation.state,
    public: seen.state,
    alive: ctx.fake.alive.size,
  }).toStrictEqual({
    state: 'running',
    vmId: source.vmId,
    phase: 'Paused',
    stored: 'running',
    public: 'parked',
    alive: 1,
  });

  await expect(ctx.client.imps.wake({ name: 'dev' })).rejects.toMatchObject({
    code: 'PARKED',
    data: { operationId: operation.id },
  });

  await expect(ctx.client.imps.wake({ name: 'copy' })).rejects.toMatchObject({
    code: 'PARKED',
    data: { operationId: operation.id },
  });
});

test('it keeps the paused source protected after removing the destination of a parked fork', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.createWokenDev();

  const source = await ctx.readSource();

  await ctx.interruptFork();
  await ctx.client.imps.remove({ name: 'copy' });

  const after = await ctx.readSource();
  const phase = await ctx.readSourceVmState();
  const [operation] = await readOperationsOfKind(ctx.db, FORK_KIND);

  expect([after.state, after.vmId, phase, operation?.state, ctx.fake.alive.size]).toStrictEqual([
    'error',
    source.vmId,
    'Paused',
    'failed',
    1,
  ]);
});

test('it stops the source VM before ending its parked fork when the source is removed', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.createWokenDev();
  await ctx.interruptFork();
  await ctx.client.imps.remove({ name: 'dev' });

  const [operation] = await readOperationsOfKind(ctx.db, FORK_KIND);
  const source = await readImpByName(ctx.db, 'dev');
  const copy = await readImpByName(ctx.db, 'copy');

  expect([source, copy, ctx.fake.alive.size, operation?.state]).toStrictEqual([
    undefined,
    undefined,
    0,
    'failed',
  ]);
});

test('it stops a fork source whose resume fails but whose stop succeeds on a minute retry', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.createWokenDev();
  await ctx.interruptFork();

  ctx.fake.queue('guestResume', 'fail');
  ctx.advance(60_000);

  await waitFor(() => {
    expect(ctx.impd.governed.operations.listParked()).toStrictEqual([]);
  });

  await ctx.imps.waitForLifecycle();

  const after = await ctx.readSource();
  const copy = await readImpByName(ctx.db, 'copy');

  expect(ctx.fake.removedJails).toContain(after.id);
  expect(ctx.cgroups.listGroups()).not.toContain(after.id);

  expect([after.state, after.vmId, ctx.fake.alive.size, copy?.state]).toStrictEqual([
    'stopped',
    null,
    0,
    undefined,
  ]);
});

test('it keeps a fork parked until admission lets the same source resume on a minute retry', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');
  updateEnv('IMP_RAM_BUDGET_MIB', '4096');

  const pool = { totalMib: 4096, freeMib: 4096 };

  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack, { env: readImpEnv(), readHugePagePool: () => ({ ...pool }) });

  await ctx.createWokenDev();

  const source = await ctx.readSource();

  await ctx.interruptFork();

  pool.freeMib = 256;

  const lines = captureImpdLogs();

  ctx.advance(60_000);

  await waitFor(() => {
    expect(lines.some((line) => line.includes('could not admit its paused VM'))).toBeTrue();
  });

  await ctx.imps.waitForLifecycle();

  await expect(ctx.client.imps.wake({ name: 'dev' })).rejects.toMatchObject({ code: 'PARKED' });

  pool.freeMib = 4096;

  ctx.advance(60_000);

  await waitFor(() => {
    expect(ctx.impd.governed.operations.listParked()).toStrictEqual([]);
  });

  await ctx.imps.waitForLifecycle();

  const after = await ctx.readSource();
  const phase = await ctx.readSourceVmState();
  const [operation] = await readOperationsOfKind(ctx.db, FORK_KIND);

  expect([after.state, after.vmId, phase, operation?.state, ctx.fake.alive.size]).toStrictEqual([
    'running',
    source.vmId,
    'Running',
    'failed',
    1,
  ]);
});

test.each(['retry', 'remove'])(
  'it keeps an already resumed source running after a cut and a failed disk undo on %s',
  async (action) => {
    updateEnv('IMP_HUGE_PAGES', '2M');
    updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');
    updateEnv('IMP_RAM_BUDGET_MIB', '4096');

    const pool = { totalMib: 4096, freeMib: 4096 };

    const baseline = buildOperationKiller({
      stopAt: Number.MAX_SAFE_INTEGER,
      moment: 'after-commit',
    });

    await using baselineStack = new AsyncDisposableStack();

    const baselineCtx = await setupTest(baselineStack, {
      wrapDatabase: baseline.wrap,
      env: readImpEnv(),
      readHugePagePool: () => ({ ...pool }),
    });

    await baselineCtx.createWokenDev();

    const setupWrites = baseline.countWrites();

    await using stack = new AsyncDisposableStack();

    // the cut falls in the write that starts the commit, after the source resumed
    const killer = buildOperationKiller({ stopAt: setupWrites + 13, moment: 'after-commit' });

    const ctx = await setupTest(stack, {
      wrapDatabase: killer.wrap,
      env: readImpEnv(),
      readHugePagePool: () => ({ ...pool }),
    });

    await ctx.createWokenDev();
    await ctx.client.imps.update({ name: 'dev', cpuLimit: 0.5 });

    const source = await ctx.readSource();

    ignoreRejection(
      ctx.forkDev(),
      'the test replaces impd during this call, and reads what the next impd finds',
    );

    await killer.stopped;

    const copy = await readImpByName(ctx.db, 'copy');

    invariant(copy);

    const copyPaths = buildImpPaths(ctx.dataDir, copy.id);

    // a directory where a file belongs fails the rerun commit's identity write and the undo's disk
    // removal, so the fork stays open after recovery
    for (const path of [copyPaths.vmIdentity, copyPaths.disk]) {
      rmSync(path, { force: true });
      mkdirSync(join(path, 'held'), { recursive: true });
    }

    await ctx.restartImpd();

    const [open] = await readOperationsOfKind(ctx.db, FORK_KIND);
    const pending = await readImpByName(ctx.db, 'copy');
    const before = await ctx.readSource();
    const running = await ctx.readSourceVmState();

    expect([
      open?.state,
      pending?.state,
      existsSync(copyPaths.disk),
      before.state,
      before.vmId,
      running,
    ]).toStrictEqual(['running', 'creating', true, 'running', source.vmId, 'Running']);

    pool.freeMib = 1;

    const lines = captureImpdLogs();

    rmSync(copyPaths.disk, { recursive: true, force: true });

    await ctx.client.imps.update({ name: 'dev', cpuLimit: 0.75 });

    ctx.cgroups.calls.length = 0;

    if (action === 'remove') {
      await ctx.client.imps.remove({ name: 'copy' });

      expect(ctx.cgroups.calls).toContain(`apply ${source.id} 0.75/${String(source.cpu.weight)}`);
    } else {
      ctx.advance(60_000);

      await waitFor(() => {
        expect(ctx.impd.governed.operations.listParked()).toStrictEqual([]);
      });

      await ctx.imps.waitForLifecycle();
    }

    const [operation] = await readOperationsOfKind(ctx.db, FORK_KIND);
    const recovered = await ctx.readSource();
    const copyAfter = await readImpByName(ctx.db, 'copy');
    const phase = await ctx.readSourceVmState();

    const refusals = lines.filter((line) => line.includes('could not admit its paused VM'));

    expect([
      operation?.state,
      copyAfter,
      recovered.state,
      recovered.vmId,
      phase,
      refusals,
    ]).toStrictEqual(['failed', undefined, 'running', source.vmId, 'Running', []]);
  },
);

test.each([
  { freeMib: 4096, expected: 'Running', refusals: 0 },
  { freeMib: 256, expected: 'Paused', refusals: 3 },
])(
  'it rolls back a cut fork of a pool imp to a $expected source with $freeMib MiB of the pool free',
  async (row) => {
    updateEnv('IMP_HUGE_PAGES', '2M');
    updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');
    updateEnv('IMP_RAM_BUDGET_MIB', '4096');

    // a pool that takes the whole budget leaves nothing outside it
    const pool = { totalMib: 4096, freeMib: 4096 };

    await using stack = new AsyncDisposableStack();

    const ctx = await setupTest(stack, {
      env: readImpEnv(),
      readHugePagePool: () => ({ ...pool }),
    });

    await ctx.createWokenDev();

    const forking = ctx.fake.hold('sleep');

    ignoreRejection(
      ctx.forkDev(),
      'the test replaces impd during this call, and reads what the next impd finds',
    );

    await forking.reached;

    pool.freeMib = row.freeMib;

    const lines = captureImpdLogs();

    await ctx.restartImpd();

    const sourceState = await ctx.readSourceVmState();

    expect(sourceState).toBe(row.expected);

    const refusals = lines.filter((line) => line.includes('could not admit its paused VM'));

    expect(refusals).toHaveLength(row.refusals);
  },
);

test.each(['network', 'disk'])(
  'it never resumes the fork after removal commits its %s step',
  async (name) => {
    await using stack = new AsyncDisposableStack();

    const killer = buildOperationKiller({
      stopAt: 1,
      moment: 'after-commit',
      step: { kind: 'imp.remove', name },
    });

    const ctx = await setupTest(stack, { wrapDatabase: killer.wrap });

    await ctx.createWokenDev();
    await ctx.interruptFork();

    ignoreRejection(ctx.client.imps.remove({ name: 'dev' }), 'the restart interrupts removal');

    await killer.stopped;

    const [abandoned] = await readOperationsOfKind(ctx.db, FORK_KIND);

    await ctx.restartImpd();
    await ctx.impd.imps.waitForLifecycle();

    const source = await readImpByName(ctx.db, 'dev');
    const copy = await readImpByName(ctx.db, 'copy');
    const removals = await readOperationsOfKind(ctx.db, 'imp.remove');

    expect([
      abandoned?.state,
      source,
      copy,
      ctx.fake.alive.size,
      removals.map((entry) => entry.state),
    ]).toStrictEqual(['failed', undefined, undefined, 0, ['succeeded', 'succeeded']]);
  },
);

test('it serializes simultaneous removals of the source and destination of a parked fork', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.createWokenDev();
  await ctx.interruptFork();

  const outcomes = await Promise.allSettled([
    ctx.client.imps.remove({ name: 'dev' }),
    ctx.client.imps.remove({ name: 'copy' }),
  ]);

  const source = await readImpByName(ctx.db, 'dev');
  const copy = await readImpByName(ctx.db, 'copy');
  const removals = await readOperationsOfKind(ctx.db, 'imp.remove');

  expect([source, copy, ctx.fake.alive.size, removals.map((entry) => entry.state)]).toStrictEqual([
    undefined,
    undefined,
    0,
    ['succeeded', 'succeeded'],
  ]);

  expect(
    outcomes.filter((entry) => entry.status === 'rejected').map((entry): unknown => entry.reason),
  ).toSatisfyAll(
    (reason: unknown) => reason instanceof Error && 'code' in reason && reason.code === 'NOT_FOUND',
  );
});

test('it retries a live fork whose source was left in error with a surviving VM', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.createWokenDev();

  ctx.fake.queue('sleep', 'fail');
  ctx.fake.queue('guestResume', 'fail', 'fail', 'fail');
  ctx.fake.queue('stop', 'fail', 'fail', 'fail');

  await expect(ctx.forkDev()).rejects.toMatchObject({ code: 'PARKED' });

  const before = await ctx.readSource();

  ctx.advance(60_000);

  await waitFor(() => {
    expect(ctx.impd.governed.operations.listParked()).toStrictEqual([]);
  });

  await ctx.imps.waitForLifecycle();

  const [operation] = await readOperationsOfKind(ctx.db, FORK_KIND);

  expect([before.state, ctx.fake.alive.size, operation?.state]).toStrictEqual([
    'error',
    0,
    'failed',
  ]);
});

test('it keeps the source charged against the huge page pool after its parked destination goes', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');
  updateEnv('IMP_RAM_BUDGET_MIB', '4096');

  const pool = { totalMib: 4096, freeMib: 4096 };

  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack, { env: readImpEnv(), readHugePagePool: () => ({ ...pool }) });

  await createReadyImp(ctx.client, { name: 'dev', memoryMib: 512, maxMemoryMib: 1024 });
  await createReadyImp(ctx.client, { name: 'peer', memoryMib: 512, maxMemoryMib: 1024 });

  await ctx.client.imps.sleep({ name: 'peer' });

  const hold = ctx.fake.hold('sleep');

  ignoreRejection(ctx.forkDev(), 'restart during snapshot');

  await hold.reached;

  pool.freeMib = 1;

  await ctx.restartImpd();
  await ctx.client.imps.remove({ name: 'copy' });

  pool.freeMib = 1024;

  await expect(ctx.client.imps.wake({ name: 'peer' })).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
  });
});

test('it records only the OOM stop when the source dies while a fork waits', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.createWokenDev();
  await ctx.interruptFork();

  const source = await ctx.readSource();

  ctx.cgroups.oomKills.set(source.id, 1);
  ctx.fake.alive.delete(getStubPid(ctx.fake, source));
  ctx.advance(60_000);

  await waitFor(() => {
    expect(ctx.impd.governed.operations.listParked()).toStrictEqual([]);
  });

  await ctx.imps.waitForLifecycle();

  const events = await readImpEventsAfter(ctx.db, { after: 0, limit: 1000 });

  invariant(events.kind === 'events');

  const stops = events.events.filter(
    (entry) =>
      entry.ev === 'ImpChanged' && entry.imp.id === source.id && entry.reason === 'stopped',
  );

  const after = await ctx.readSource();

  expect([stops.length, after.state, after.error]).toStrictEqual([
    1,
    'stopped',
    'its memory limit killed firecracker',
  ]);
});

test('it retries the destination cleanup when an obstruction remains after the fork undo', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.createWokenDev();
  await ctx.interruptFork();

  const copy = await readImpByName(ctx.db, 'copy');

  invariant(copy);

  const disk = buildImpPaths(ctx.dataDir, copy.id).disk;

  mkdirSync(join(disk, 'held'), { recursive: true });

  ctx.advance(60_000);

  await waitFor(() => {
    expect(ctx.impd.governed.operations.listParked().map((entry) => entry.kind)).toStrictEqual([
      'imp.remove',
    ]);
  });

  await ctx.imps.waitForLifecycle();

  rmSync(disk, { recursive: true, force: true });

  ctx.advance(60_000);

  await waitFor(() => {
    expect(ctx.impd.governed.operations.listParked()).toStrictEqual([]);
  });

  await ctx.imps.waitForLifecycle();

  const gone = await readImpByName(ctx.db, 'copy');

  expect(gone).toBeUndefined();
});

test.each(['minute', 'restart'])(
  'it resumes cleanup at the next %s after losing the transaction that queues removal',
  async (recovery) => {
    await using stack = new AsyncDisposableStack();

    const ctx = await setupTest(stack);

    await ctx.createWokenDev();

    const source = await ctx.readSource();

    await ctx.interruptFork();

    await runSql(
      ctx.db,
      `CREATE TRIGGER refuse_removal BEFORE INSERT ON operations WHEN NEW.kind = 'imp.remove'
    BEGIN SELECT RAISE(ABORT, 'removal interrupted'); END`,
    );

    const lines = captureImpdLogs();

    ctx.advance(60_000);

    await waitFor(() => {
      expect(lines.some((line) => line.includes('removal interrupted'))).toBeTrue();
    });

    await ctx.imps.waitForLifecycle();

    const [fork] = await readOperationsOfKind(ctx.db, FORK_KIND);
    const removals = await readOperationsOfKind(ctx.db, 'imp.remove');
    const pending = await readImpByName(ctx.db, 'copy');

    expect([fork?.state, removals, pending?.state]).toStrictEqual(['failed', [], 'creating']);

    await runSql(ctx.db, 'DROP TRIGGER refuse_removal');

    if (recovery === 'minute') {
      ctx.advance(60_000);
    } else {
      await ctx.restartImpd();
    }

    await waitFor(async () => {
      const copy = await readImpByName(ctx.db, 'copy');

      expect(copy).toBeUndefined();
    });

    const after = await ctx.readSource();

    expect([after.state, after.vmId]).toStrictEqual(['running', source.vmId]);
  },
);

test('it stamps the same-size fork disk at completion after the sleep event', async () => {
  await using stack = new AsyncDisposableStack();

  const start = Date.UTC(2026, 5, 2);

  const ctx = await setupTest(stack, { frozenClockMs: start });

  await ctx.imps.createImp({ name: 'dev', diskMib: 1 });
  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });

  const source = await ctx.readSource();

  observeImpWrites(ctx.db, async (trx) => {
    const before = await readImpByName(trx, 'copy');

    return async () => {
      const after = await readImpByName(trx, 'copy');

      return () => () => {
        if (before?.state === 'creating' && after?.state === 'sleeping') {
          ctx.advance(50);
        }
      };
    };
  });

  const head = await ctx.db.log.readHead();

  const barrier = ctx.fake.hold('sleep');
  const fork = ctx.forkDev();

  await barrier.reached;

  ctx.advance(100);
  barrier.release();

  await fork;

  const events = await readLoggedEvents(ctx.db, head);
  const copy = await readImpByName(ctx.db, 'copy');

  const times = events.flatMap((event) =>
    event.ev === 'ImpChanged' && event.reason === 'slept' && event.imp.name === 'copy'
      ? [{ created: event.imp.createdAt.getTime(), changed: event.imp.diskChangedAtMs }]
      : [],
  );

  expect(times).toStrictEqual([{ created: start, changed: start + 100 }]);

  expect([
    copy?.state,
    copy?.diskBytes,
    copy?.isDiskGrowPending,
    copy?.diskChangedAtMs,
  ]).toStrictEqual(['sleeping', source.diskBytes, source.isDiskGrowPending, start + 150]);

  expect(
    events.filter((event) => event.ev === 'ImpChanged' && event.reason === 'resized'),
  ).toBeEmpty();
});
