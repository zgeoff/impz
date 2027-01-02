import { expect, onTestFinished, test } from 'bun:test';
import { copyFile } from 'node:fs/promises';
import { readOpenOperations, readOperationsOfKind } from '@impz/durable';
import { runCommand } from '@impz/process-bun';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startImpdLogCapture } from '@impz/testing/stand-in/platform/start-impd-log-capture';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpd } from '@impz/testing/stand-in/start-test-impd';
import { buildStubVmm } from '@impz/testing/stand-in/vm/build-stub-vmm';
import { ignoreRejection, toSettledResult } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { claimFreePorts } from '@zgeoff/testing/process';
import invariant from 'tiny-invariant';
import { WAKE_KIND } from '../core/life/load/wake-params';
import { listImps, readImpByName } from '../core/rows/list-imps';
import { readBrokenInvariants } from '../test-utils/core/read-broken-invariants';
import { buildKillPoints } from '../test-utils/platform/build-kill-points';
import { buildOperationKiller } from '../test-utils/platform/build-operation-killer';
import { captureImpdLogs } from '../test-utils/platform/capture-impd-logs';
import { seedAwakeUntil } from '../test-utils/platform/seed-awake-until';
import { seedImpClaim } from '../test-utils/platform/seed-imp-claim';
import { wrapAsyncCalls } from '../test-utils/platform/wrap-async-calls';
import { buildStubCpuCgroups } from '../test-utils/vm/build-stub-cpu-cgroups';
import { createXfsBackend } from '../vm/storage/create-xfs-backend';
import type { ImpdStartupStep } from './impd-startup-steps';

type Options = NonNullable<Parameters<typeof startTestImpd>[1]>;

type WrapCall = Parameters<typeof wrapAsyncCalls>[2];

// Starts an impd that hands its calls to the disk, the network and the VMs through `wrapCall`
async function setupTest(options: Options, wrapCall: WrapCall = (_method, run) => run()) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const logs = captureImpdLogs();
  const vmm = buildStubVmm();
  const startGeneration = vmm.startGeneration;

  vmm.startGeneration = () =>
    wrapAsyncCalls(
      startGeneration(),
      [
        'launch',
        'configureBoot',
        'loadMemory',
        'resume',
        'readVmState',
        'stopVm',
        'removeOrphanJails',
      ],
      wrapCall,
    );

  const ctx = await startTestImpd(stack, {
    vmm,
    guest: {},
    frozenClockMs: Date.UTC(2026, 0, 1),
    runNft: () => wrapCall('runNft', () => Promise.resolve()),
    wrapNetns: (devices) => wrapAsyncCalls(devices, ['writeRuleset'], wrapCall),
    createStorage: (dataDir) =>
      wrapAsyncCalls(
        createXfsBackend({ dataDir, now: Date.now, run: runCommand, cloneFile: copyFile }),
        ['start', 'createImpDisk', 'removeImpDisk'],
        wrapCall,
      ),
    ...options,
    env: { IMP_GUEST_NETNS: 'true', IMP_BOOT_TEMPLATES: 'false', ...options.env },
  });

  await ctx.createTestImage('ubuntu');

  const waitForWork = () =>
    waitFor(async () => {
      const open = await readOpenOperations(ctx.db);

      expect(open.map((entry) => entry.kind)).toStrictEqual([]);
    });

  const createSleepingImp = async (name: string) => {
    await createReadyImp(ctx.client, { name });

    await ctx.client.imps.sleep({ name });
  };

  // a start takes over the ports of an impd that stopped, and never those of one that was killed
  const restartOnFreePorts = async () => {
    const ports = claimFreePorts(3);

    await ctx.restartImpd(undefined, {
      env: {
        IMP_API_PORT: String(ports.take()),
        IMP_BROKER_PORT: String(ports.take()),
        IMP_EGRESS_DNS_PORT: String(ports.take()),
      },
    });
  };

  // the harness reads the impd of the last start through getters, which a spread would freeze
  return Object.assign(ctx, { logs, waitForWork, createSleepingImp, restartOnFreePorts });
}

test('it runs the steps in order', async () => {
  const claims = Promise.withResolvers<void>();
  const longWork = Promise.withResolvers<void>();
  const steps: string[] = [];

  const wake = buildOperationKiller({
    step: { kind: WAKE_KIND, name: 'loadMemory' },
    stopAt: 1,
    moment: 'after-commit',
  });

  const first = { wrap: wake.wrap, isOver: false };

  // the forks part drops the captures of cut forks in `afterImps`
  const commits = buildKillPoints((point, writes) => {
    if (point.moment === 'after' && writes.some((x) => x.parameters.includes('forks:pending'))) {
      steps.push('- drop the captures of cut forks');
    }

    return false;
  });

  onTestFinished(
    startImpdLogCapture((line) => {
      if (line.includes('api on :')) {
        steps.push('- listen');
      }
    }),
  );

  // the calls that show the work of a step, where no other step of this start makes the same call
  const shown = new Set(['start', 'runNft', 'writeRuleset', 'stopVm', 'removeOrphanJails']);

  const ctx = await setupTest(
    {
      wrapDatabase: (db) => first.wrap(db),
      boundaries: {
        onStartupStep: (step) => {
          steps.push(step);

          if (first.isOver && step === 'claims') {
            claims.resolve();
          }
        },
        claimOwners: [
          {
            feature: 'fixture',

            // the claims end only once the cut create goes on, so it can't begin in a later step
            recover: async (imp) => {
              await longWork.promise;

              steps.push(`- recover ${imp.name}`);
            },
          },
        ],
      },
    },
    async (method, run) => {
      if (first.isOver && method === 'createImpDisk') {
        await claims.promise;

        steps.push(`- ${method}`);
        longWork.resolve();
      }

      if (shown.has(method)) {
        steps.push(`- ${method}`);
      }

      return run();
    },
  );

  const claimed = await createReadyImp(ctx.client, { name: 'claimed' });

  await seedImpClaim(ctx, claimed.id, 'fixture');

  await ctx.createSleepingImp('waking');

  const boot = ctx.fake.hold('boot');

  ignoreRejection(createReadyImp(ctx.client, { name: 'making' }), 'impd dies during this call');

  await boot.reached;

  ignoreRejection(ctx.client.imps.wake({ name: 'waking' }), 'impd dies during this call');

  await wake.stopped;

  boot.release();
  commits.arm();

  first.wrap = commits.wrapDatabase;
  first.isOver = true;
  steps.length = 0;

  await ctx.restartImpd();

  expect(steps).toStrictEqual([
    'build',
    'check-list',
    'disks',
    '- start',
    'beforeImps',
    '- runNft',
    'networks',

    // the claimed, the waking and the created imp
    '- writeRuleset',
    '- writeRuleset',
    '- writeRuleset',
    'cut-work',

    // the boot inside the cut create
    '- stopVm',
    'match',
    '- removeOrphanJails',
    'long-work',
    'claims',
    '- createImpDisk',
    '- recover claimed',
    'afterImps',
    '- drop the captures of cut forks',
    'open',
    '- listen',
  ]);
});

test('it touches no VM after a kill until the table of the firewall is in force', async () => {
  const wake = buildOperationKiller({
    step: { kind: WAKE_KIND, name: 'loadMemory' },
    stopAt: 1,
    moment: 'after-commit',
  });

  const asked = Promise.withResolvers<void>();
  const table = Promise.withResolvers<void>();
  const next = { wrap: wake.wrap, isHeld: false };
  const calls: string[] = [];

  const ctx = await setupTest({ wrapDatabase: (db) => next.wrap(db) }, async (method, run) => {
    calls.push(method);

    if (next.isHeld && method === 'runNft') {
      asked.resolve();

      await table.promise;
    }

    return run();
  });

  await createReadyImp(ctx.client, { name: 'awake' });

  await ctx.createSleepingImp('waking');

  const boot = ctx.fake.hold('boot');

  ignoreRejection(createReadyImp(ctx.client, { name: 'making' }), 'impd dies during this call');

  await boot.reached;

  ignoreRejection(ctx.client.imps.wake({ name: 'waking' }), 'impd dies during this call');

  await wake.stopped;

  boot.release();

  next.wrap = buildKillPoints(1).wrapDatabase;
  next.isHeld = true;
  calls.length = 0;

  const starting = ctx.restartImpd();

  await asked.promise;

  ctx.advance(10_000);

  const held = { calls: [...calls], logs: ctx.logs.filter((line) => line.includes('waiting for')) };

  table.resolve();

  await starting;

  await ctx.waitForWork();
  await ctx.imps.waitForLifecycle();

  const imps = await listImps(ctx.db);

  expect({
    held,
    calls: [...new Set(calls)],
    imps: imps.map((imp) => [imp.name, imp.state]),
  }).toStrictEqual({
    held: {
      calls: ['start', 'runNft'],
      logs: ['INFO impd.imps waiting for network-policy in beforeImps'],
    },

    // the running imp is taken over, the cut wake goes on, and the cut create boots its imp
    calls: expect.toIncludeAllMembers(['readVmState', 'resume', 'launch']),
    imps: [
      ['awake', 'running'],
      ['making', 'running'],
      ['waking', 'running'],
    ],
  });
});

test.each([
  { step: 'disks', moment: 'before', method: 'start' },
  { step: 'disks', moment: 'after', method: 'start' },
  { step: 'beforeImps', moment: 'before', method: 'runNft' },
  { step: 'beforeImps', moment: 'after', method: 'runNft' },
  { step: 'networks', moment: 'before', method: 'writeRuleset' },
  { step: 'networks', moment: 'after', method: 'writeRuleset' },
  { step: 'cut-work', moment: 'after', method: 'stopVm' },
  { step: 'cut-work', moment: 'before', method: 'resume' },
  { step: 'cut-work', moment: 'after', method: 'resume' },
  { step: 'match', moment: 'before', method: 'removeOrphanJails' },
  { step: 'match', moment: 'after', method: 'removeOrphanJails' },
  { step: 'long-work', moment: 'after', method: 'removeImpDisk' },
  { step: 'long-work', moment: 'before', method: 'createImpDisk' },
  { step: 'long-work', moment: 'after', method: 'createImpDisk' },
  { step: 'long-work', moment: 'before', method: 'launch' },
  { step: 'long-work', moment: 'after', method: 'launch' },
  { step: 'long-work', moment: 'after', method: 'configureBoot' },
  { step: 'long-work', moment: 'after', method: 'resume' },

  // the commit that drops the captures of cut forks
  { step: 'afterImps', moment: 'before', method: 'forks:pending' },
  { step: 'afterImps', moment: 'after', method: 'forks:pending' },
] as const)('it recovers from a kill $moment $method in the step $step of a start', async (row) => {
  const wake = buildOperationKiller({
    step: { kind: WAKE_KIND, name: 'loadMemory' },
    stopAt: 1,
    moment: 'after-commit',
  });

  const start = buildKillPoints(
    (point, writes) =>
      point.moment === row.moment &&
      (point.kind === 'driver'
        ? point.method === row.method
        : writes.some((query) => query.parameters.includes(row.method))),
  );

  const calls: { wrap: WrapCall } = { wrap: (_method, run) => run() };
  const next = { wrap: wake.wrap, isDying: false };

  const ctx = await setupTest(
    {
      wrapDatabase: (db) => next.wrap(db),
      boundaries: {
        onStartupStep: (step) => {
          if (next.isDying && step === row.step) {
            start.arm();
          }
        },
      },
    },
    (method, run) => calls.wrap(method, run),
  );

  await createReadyImp(ctx.client, { name: 'awake' });
  await createReadyImp(ctx.client, { name: 'stopped' });

  await ctx.client.imps.stop({ name: 'stopped' });
  await ctx.createSleepingImp('asleep');
  await ctx.createSleepingImp('waking');

  const boot = ctx.fake.hold('boot');

  ignoreRejection(createReadyImp(ctx.client, { name: 'making' }), 'impd dies during this call');

  await boot.reached;

  ignoreRejection(ctx.client.imps.wake({ name: 'waking' }), 'impd dies during this call');

  await wake.stopped;

  boot.release();

  next.wrap = start.wrapDatabase;
  calls.wrap = start.wrapCall;
  next.isDying = true;

  const dying = toSettledResult(ctx.restartImpd());

  // a dead process holds nothing, so the start closes what it opened once the test has its answer
  onTestFinished(async () => {
    start.unwind();

    await dying;
  });

  await start.stopped;

  next.wrap = (db) => db;
  calls.wrap = (_method, run) => run();
  next.isDying = false;

  await ctx.restartOnFreePorts();
  await ctx.waitForWork();
  await ctx.imps.waitForLifecycle();

  const imps = await listImps(ctx.db);

  expect({
    imps: imps.map((imp) => [imp.name, imp.state]),
    vms: ctx.fake.alive.size,
    broken: await readBrokenInvariants(ctx, true),
  }).toStrictEqual({
    imps: [
      ['asleep', 'sleeping'],
      ['awake', 'running'],
      ['making', 'running'],
      ['stopped', 'stopped'],
      ['waking', 'running'],
    ],
    vms: 3,
    broken: [],
  });
});

test.each(
  (
    [
      {
        kind: 'imp.new',
        cutStep: 'disk',
        arrange: () => Promise.resolve(),
        run: (ctx: TestImpd) => createReadyImp(ctx.client, { name: 'dev' }),
        ends: 'succeeded',
        state: 'running',
      },
      {
        kind: 'vm.boot',
        cutStep: 'launch',
        arrange: async (ctx: TestImpd) => {
          await createReadyImp(ctx.client, { name: 'dev' });

          await ctx.client.imps.stop({ name: 'dev' });
        },
        run: (ctx: TestImpd) => ctx.client.imps.start({ name: 'dev' }),

        // the boot ends, and its VM is stopped, since the start that asked for it is gone
        ends: 'succeeded',
        state: 'stopped',
      },
      {
        kind: 'vm.template-restore',
        cutStep: 'loadMemory',
        arrange: async (ctx: TestImpd) => {
          // the second boot of a shape builds its template
          await createReadyImp(ctx.client, { name: 'dev' });

          await ctx.client.imps.stop({ name: 'dev' });
          await ctx.client.imps.start({ name: 'dev' });
          await ctx.imps.bootTemplates?.stop();
          await ctx.client.imps.stop({ name: 'dev' });
        },
        run: (ctx: TestImpd) => ctx.client.imps.start({ name: 'dev' }),
        ends: 'failed',
        state: 'stopped',
      },
      {
        // the first wake of a fork that has the memory of its source
        kind: 'vm.claim-wake',
        cutStep: 'loadMemory',
        arrange: async (ctx: TestImpd) => {
          await createReadyImp(ctx.client, { name: 'source' });

          await ctx.client.imps.fork({ source: 'source', name: 'dev', memory: true });
        },
        run: (ctx: TestImpd) => ctx.client.imps.wake({ name: 'dev' }),
        ends: 'succeeded',
        state: 'running',
      },
      {
        kind: 'vm.sleep',
        cutStep: 'writeMemory',
        arrange: (ctx: TestImpd) => createReadyImp(ctx.client, { name: 'dev' }),
        run: (ctx: TestImpd) => ctx.client.imps.sleep({ name: 'dev' }),
        ends: 'failed',
        state: 'running',
      },
      {
        kind: 'vm.sleep',
        cutStep: 'stop',
        arrange: (ctx: TestImpd) => createReadyImp(ctx.client, { name: 'dev' }),
        run: (ctx: TestImpd) => ctx.client.imps.sleep({ name: 'dev' }),
        ends: 'succeeded',
        state: 'sleeping',
      },
      {
        kind: 'vm.forced-sleep',
        cutStep: 'writeMemory',
        arrange: (ctx: TestImpd) => createReadyImp(ctx.client, { name: 'dev' }),
        run: (ctx: TestImpd) => ctx.client.imps.sleep({ name: 'dev', force: true }),
        ends: 'failed',
        state: 'running',
      },
      {
        kind: 'vm.forced-sleep',
        cutStep: 'stop',
        arrange: (ctx: TestImpd) => createReadyImp(ctx.client, { name: 'dev' }),
        run: (ctx: TestImpd) => ctx.client.imps.sleep({ name: 'dev', force: true }),
        ends: 'succeeded',
        state: 'sleeping',
      },
      {
        kind: 'imp.stop',
        cutStep: 'stop',
        arrange: (ctx: TestImpd) => createReadyImp(ctx.client, { name: 'dev' }),
        run: (ctx: TestImpd) => ctx.client.imps.stop({ name: 'dev' }),
        ends: 'succeeded',
        state: 'stopped',
      },
      {
        kind: 'imp.restart',
        cutStep: 'boot',
        arrange: async (ctx: TestImpd) => {
          const imp = await createReadyImp(ctx.client, { name: 'dev' });

          await seedAwakeUntil(ctx.impd.tableCore, imp.id, ctx.now() + 900_000);
        },
        run: async (ctx: TestImpd) => {
          const watchdog = ctx.impd.watchdog;

          const imp = await readImpByName(ctx.db, 'dev');

          invariant(watchdog && imp);

          watchdog.follow({ ...imp, vmID: imp.vmId }, { kind: 'silent' });
          ctx.advance(11_000);
          ctx.fake.queue('agentReady', 'fail', 'fail');
          watchdog.follow({ ...imp, vmID: imp.vmId }, { kind: 'silent' });

          await watchdog.settle();
        },
        ends: 'succeeded',
        state: 'running',
      },
      {
        kind: 'imp.restore',
        cutStep: 'swap',
        arrange: async (ctx: TestImpd) => {
          await createReadyImp(ctx.client, { name: 'dev' });

          await ctx.client.checkpoints.create({ name: 'dev', label: 'base' });
        },
        run: async (ctx: TestImpd) => {
          const [checkpoint] = await ctx.client.checkpoints.list({ name: 'dev' });

          invariant(checkpoint);

          await ctx.client.checkpoints.restore({ name: 'dev', checkpoint: checkpoint.id });
        },
        ends: 'succeeded',
        state: 'running',
      },
      {
        // the boot inside a restore
        kind: 'vm.restore-boot',
        cutStep: 'launch',
        arrange: async (ctx: TestImpd) => {
          await createReadyImp(ctx.client, { name: 'dev' });

          await ctx.client.checkpoints.create({ name: 'dev', label: 'base' });
        },
        run: async (ctx: TestImpd) => {
          const [checkpoint] = await ctx.client.checkpoints.list({ name: 'dev' });

          invariant(checkpoint);

          await ctx.client.checkpoints.restore({ name: 'dev', checkpoint: checkpoint.id });
        },

        // a kill alone ends it so too: the disk is swapped, and the VM of a cut boot is stopped
        ends: 'failed',
        state: 'error',
      },
      {
        kind: 'imp.grow',
        cutStep: 'grow',
        arrange: (ctx: TestImpd) => createReadyImp(ctx.client, { name: 'dev' }),
        run: (ctx: TestImpd) => ctx.client.imps.resizeDisk({ name: 'dev', diskMib: 3072 }),
        ends: 'succeeded',
        state: 'running',
      },
      {
        kind: 'imp.remove',
        cutStep: 'network',
        arrange: (ctx: TestImpd) => createReadyImp(ctx.client, { name: 'dev' }),
        run: (ctx: TestImpd) => ctx.client.imps.remove({ name: 'dev' }),
        ends: 'succeeded',
        state: undefined,
      },
      {
        kind: 'files.capture',
        cutStep: 'stage',
        arrange: (ctx: TestImpd) => createReadyImp(ctx.client, { name: 'dev' }),
        run: (ctx: TestImpd) => ctx.client.checkpoints.create({ name: 'dev', label: 'base' }),
        ends: 'failed',
        state: 'running',
      },
      {
        kind: 'files.capture',
        cutStep: 'commit',
        arrange: (ctx: TestImpd) => createReadyImp(ctx.client, { name: 'dev' }),
        run: (ctx: TestImpd) => ctx.client.checkpoints.create({ name: 'dev', label: 'base' }),
        ends: 'succeeded',
        state: 'running',
      },
    ] as const
  ).flatMap((work) => [
    { step: 'cut-work' as const, ...work },
    { step: 'long-work' as const, ...work },
  ]),
)(
  'it settles $kind cut in $cutStep when a signal ended a start at the step $step, and parks none of it',
  async (row) => {
    const killer = buildOperationKiller({
      step: { kind: row.kind, name: row.cutStep, state: 'running' },
      stopAt: 1,
      moment: 'after-commit',
    });

    const request = { controller: new AbortController(), isDue: false };
    const steps: ImpdStartupStep[] = [];

    // each start has a view of the database of its own, as two processes do
    const next = { wrap: buildKillPoints(1).wrapDatabase };

    const ctx = await setupTest({
      cgroups: buildStubCpuCgroups().cgroups,
      env: {
        IMP_JAILER: String(row.kind === 'vm.claim-wake'),
        IMP_BOOT_TEMPLATES: String(row.kind === 'vm.template-restore'),
        IMP_WATCHDOG_ACTION: 'restart',
        IMP_WATCHDOG_TIMEOUT_S: '10',
      },
      boundaries: {
        shutdown: {
          get signal() {
            return request.controller.signal;
          },
          sleepImps: false,
        },
        onStartupStep: (step) => {
          steps.push(step);

          if (request.isDue && step === row.step) {
            request.controller.abort();
          }
        },
      },
      wrapDatabase: (db) => next.wrap(db),
    });

    await row.arrange(ctx);

    next.wrap = killer.wrap;

    await ctx.restartImpd();

    ignoreRejection(
      Promise.try<unknown>(() => row.run(ctx)),
      'impd dies during this call',
    );

    await killer.stopped;

    next.wrap = buildKillPoints(1).wrapDatabase;
    request.isDue = true;

    const signalled = await toSettledResult(ctx.restartImpd());

    const lastStep = steps.at(-1);

    next.wrap = buildKillPoints(1).wrapDatabase;
    request.isDue = false;

    request.controller = new AbortController();

    await ctx.restartImpd();
    await ctx.waitForWork();
    await ctx.imps.waitForLifecycle();

    const work = await readOperationsOfKind(ctx.db, row.kind);
    const after = await readImpByName(ctx.db, 'dev');

    expect({
      signalled,
      lastStep,
      ends: work.at(-1)?.state,
      parkings: ctx.logs.filter((line) => line.includes('parked')),
      state: after?.state,
      broken: await readBrokenInvariants(ctx, true),
    }).toStrictEqual({
      // the reason of the signal says that the stop left nothing running
      signalled: {
        status: 'rejected',
        reason: expect.objectContaining({ name: 'AbortError' }),
      },
      lastStep: row.step,
      ends: row.ends,
      parkings: [],
      state: row.state,
      broken: [],
    });
  },
);

test('it goes on with a cut create whose disk fails once a signal ends the start', async () => {
  const making = Promise.withResolvers<void>();
  const stop = Promise.withResolvers<void>();

  const killer = buildOperationKiller({
    step: { kind: 'imp.new', name: 'disk', state: 'running' },
    stopAt: 1,
    moment: 'after-commit',
  });

  const next = { wrap: buildKillPoints(1).wrapDatabase, isCut: false };

  const signal = new AbortController();

  const request = { signal: new AbortController().signal };

  const ctx = await setupTest(
    {
      wrapDatabase: (db) => next.wrap(db),
      boundaries: {
        shutdown: {
          get signal() {
            return request.signal;
          },

          // a start that a signal ended reads this just before it stops impd
          get sleepImps() {
            stop.resolve();

            return false;
          },
        },
        claimOwners: [
          {
            feature: 'fixture',
            recover: async () => {
              await making.promise;

              signal.abort();
            },
          },
        ],
      },
    },
    async (method, run) => {
      if (next.isCut && method === 'createImpDisk') {
        making.resolve();

        await stop.promise;

        throw new Error('the copy of the disk was interrupted');
      }

      return run();
    },
  );

  const claimed = await createReadyImp(ctx.client, { name: 'claimed' });

  next.wrap = killer.wrap;

  await ctx.restartImpd();

  await seedImpClaim(ctx, claimed.id, 'fixture');

  ignoreRejection(createReadyImp(ctx.client, { name: 'dev' }), 'impd dies during this call');

  await killer.stopped;

  next.wrap = buildKillPoints(1).wrapDatabase;
  next.isCut = true;
  request.signal = signal.signal;

  const signalled = await toSettledResult(ctx.restartImpd());
  const creates = await readOperationsOfKind(ctx.db, 'imp.new');

  const cut = creates.at(-1);

  next.wrap = buildKillPoints(1).wrapDatabase;
  next.isCut = false;

  request.signal = new AbortController().signal;

  await ctx.restartImpd();
  await ctx.waitForWork();

  const after = await readImpByName(ctx.db, 'dev');

  expect({ signalled, cut: cut?.state, state: after?.state }).toStrictEqual({
    signalled: {
      status: 'rejected',
      reason: expect.objectContaining({ name: 'AbortError' }),
    },
    cut: 'running',
    state: 'running',
  });
});
