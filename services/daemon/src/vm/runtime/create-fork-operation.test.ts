import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { readOperationsOfKind } from '@impz/durable';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection } from '@zgeoff/std';
import { updateEnv } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { readImpByName } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readBrokenInvariants } from '../../test-utils/imps/read-broken-invariants';
import { buildOperationKiller } from '../../test-utils/platform/build-operation-killer';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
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
  const cgroups = buildStubCpuCgroups();

  const ctx = await startTestImpd(stack, {
    cgroups: cgroups.cgroups,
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
    readSource,

    // a source that has slept and woken, so it tracks dirty pages
    createWokenDev: async () => {
      await createReadyImp(ctx.client, { name: 'dev' });

      await ctx.client.imps.sleep({ name: 'dev' });
      await ctx.client.imps.wake({ name: 'dev' });
    },
    forkDev: () => ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true }),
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

test('it names the VM of a source in the error row of its imp when a restart cuts a fork whose undo can neither resume nor stop it', async () => {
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

  const recovered = await ctx.readSource();

  expect({ state: recovered.state, vmId: recovered.vmId }).toStrictEqual({
    state: 'error',
    vmId: source.vmId,
  });
});

test('it keeps a source running when a restart cuts its fork after the resume and the undo cannot remove the fork disk', async () => {
  const baseline = buildOperationKiller({
    stopAt: Number.MAX_SAFE_INTEGER,
    moment: 'after-commit',
  });

  await using baselineStack = new AsyncDisposableStack();

  const baselineCtx = await setupTest(baselineStack, { wrapDatabase: baseline.wrap });

  await baselineCtx.createWokenDev();

  const setupWrites = baseline.countWrites();

  await using stack = new AsyncDisposableStack();

  // the cut falls in the write that starts the commit, after the source resumed
  const killer = buildOperationKiller({ stopAt: setupWrites + 13, moment: 'after-commit' });

  const ctx = await setupTest(stack, { wrapDatabase: killer.wrap });

  await ctx.createWokenDev();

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

  const [operation] = await readOperationsOfKind(ctx.db, FORK_KIND);
  const recovered = await ctx.readSource();
  const copyAfter = await readImpByName(ctx.db, 'copy');

  // the open operation keeps the fork's row and disk for the undo that the next recovery retries
  expect({
    operation: operation?.state,
    copy: copyAfter?.state,
    isDiskLeft: existsSync(copyPaths.disk),
    source: { state: recovered.state, vmId: recovered.vmId },
    vm: await ctx.readSourceVmState(),
  }).toStrictEqual({
    operation: 'running',
    copy: 'creating',
    isDiskLeft: true,
    source: { state: 'running', vmId: source.vmId },
    vm: 'Running',
  });
});

test.each([
  { freeMib: 4096, expected: 'Running', refusals: 0 },
  { freeMib: 256, expected: 'Paused', refusals: 2 },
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
