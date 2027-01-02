import { expect, onTestFinished, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { readOperationsOfKind } from '@impz/durable';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { openDatabaseFile } from '@impz/testing/stand-in/platform/open-database-file';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { STUB_AGENT_VERSION } from '@impz/testing/stand-in/vm/build-stub-vmm';
import { ignoreRejection } from '@zgeoff/std';
import { updateEnv, waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { readBrokenInvariants } from '../../../test-utils/core/read-broken-invariants';
import { waitForOutcome } from '../../../test-utils/core/wait-for-outcome';
import { buildOperationKiller } from '../../../test-utils/platform/build-operation-killer';
import { buildOperationTrace } from '../../../test-utils/platform/build-operation-trace';
import { buildStatementLog } from '../../../test-utils/platform/build-statement-log';
import { collectWriteTransaction } from '../../../test-utils/platform/collect-write-transaction';
import { readLoggedEvents } from '../../../test-utils/platform/read-logged-events';
import { seedOperation } from '../../../test-utils/platform/seed-operation';
import { buildMockWakeParams } from '../../../test-utils/vm/build-mock-wake-params';
import { buildStubCpuCgroups } from '../../../test-utils/vm/build-stub-cpu-cgroups';
import { buildTestVmPaths } from '../../../test-utils/vm/build-test-vm-paths';
import { readSleepFiles } from '../../../test-utils/vm/read-sleep-files';
import { readSleepMeta } from '../../../test-utils/vm/read-sleep-meta';
import { seedSleepMeta } from '../../../test-utils/vm/seed-sleep-meta';
import { seedSpentSleepMemory } from '../../../test-utils/vm/seed-spent-sleep-memory';
import type { TapDevices } from '../../drivers/network/types';
import { VmSurvivedError } from '../../drivers/vm/vm-survived-error';
import type { LoggedDatabase } from '../../events/open-imp-database';
import { readHeldArtifacts } from '../../files/artifacts/read-held-artifacts';
import { readTaggedArtifact } from '../../files/artifacts/read-tagged-artifact';
import { buildSleepTag } from '../../files/build-sleep-tag';
import { listImps, readImpByName } from '../../rows/list-imps';
import { buildRefused } from '../../tables/refused';
import type { StartHooks } from '../hooks/types';
import { WAKE_KIND } from '../load/wake-params';

interface TestOptions {
  readonly taps?: TapDevices;
  readonly isJailed?: boolean;
  readonly hugePool?: { readonly totalMib: number; readonly freeMib: number };
  readonly wrapDatabase?: (db: LoggedDatabase) => LoggedDatabase;
  readonly hooks?: StartHooks;
}

async function setupTest(options: Readonly<TestOptions> = {}) {
  const stack = new AsyncDisposableStack();

  // In Bun, an arrow here keeps the test daemon reachable until the file ends.
  onTestFinished(stack.disposeAsync.bind(stack));

  const stubCgroups = buildStubCpuCgroups();
  const isJailed = options.isJailed ?? false;
  const hugePool = options.hugePool;

  const harness = await startTestImpd(stack, {
    env: { ...readImpEnv(), IMP_JAILER: String(isJailed) },
    ...(isJailed && { cgroups: stubCgroups.cgroups }),
    ...(hugePool !== undefined && { readHugePagePool: () => hugePool }),
    boundaries: {
      ...(options.taps !== undefined && { taps: options.taps }),
      ...(options.hooks !== undefined && {
        startParts: [
          {
            name: 'traffic',
            hookCodes: { start: ['PRECONDITION_FAILED'] },
            hooks: options.hooks,
          },
        ],
      }),
    },
    ...(options.wrapDatabase !== undefined && { wrapDatabase: options.wrapDatabase }),
  });

  await harness.createTestImage('ubuntu');

  const listEvents = async () => {
    const logID = await harness.db.log.readLogID();

    return harness.client.events.list({ after: 0, logID, limit: 1000 });
  };

  // the fallback of the last event that ended a boot
  const readEventFallback = async () => {
    const page = await listEvents();

    const fallbacks = page.events.flatMap((event) =>
      event.ev === 'ImpChanged' && event.reason === 'booted' ? [event.detail?.fallback] : [],
    );

    return fallbacks.at(-1);
  };

  // the detail of every event that ended a wake that restored its memory
  const readWokeDetails = async () => {
    const page = await listEvents();

    return page.events.flatMap((event) =>
      event.ev === 'ImpChanged' && event.reason === 'woke' ? [event.detail] : [],
    );
  };

  // the events that stopped the imp, as a wake that ran its guest leaves it
  const readStoppedEvents = async () => {
    const page = await listEvents();

    return page.events.filter((event) => event.ev === 'ImpChanged' && event.reason === 'stopped');
  };

  const readColdBootReason = async (name: string) => {
    const shown = await harness.client.imps.get({ name });

    return shown.coldBootReason;
  };

  return Object.assign(harness, {
    stubCgroups,
    readEventFallback,
    readWokeDetails,
    readStoppedEvents,
    readColdBootReason,
  });
}

test('it codes a wake with no snapshot as none, in the event and the status', async () => {
  const ctx = await setupTest();
  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  // a cut wake that resumed leaves the imp asleep with its memory spent: no tag names it
  await seedSpentSleepMemory(ctx, created.id);

  await seedOperation(ctx.db, {
    kind: WAKE_KIND,
    params: buildMockWakeParams({ impId: created.id }),
    targetId: created.id,
    state: 'queued',
    nowMs: ctx.now(),
  });

  await ctx.client.imps.wake({ name: 'dev' });

  const logged = await ctx.readEventFallback();
  const shown = await ctx.readColdBootReason('dev');

  expect(logged).toStrictEqual({
    reason: { code: 'none' },
    atMs: expect.any(Number),
    isMemoryKept: false,
  });

  expect(shown).toBe('no snapshot it can load');
});

test('it codes a wake on a host with another Firecracker as incompatible, with the part, was and now', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.restartImpd({ ...ctx.readIdentity(), firecrackerVersion: 'v1.18.0' });
  await ctx.client.imps.wake({ name: 'dev' });

  const logged = await ctx.readEventFallback();
  const shown = await ctx.readColdBootReason('dev');

  expect(logged).toStrictEqual({
    reason: { code: 'incompatible', part: 'vmmVersion', was: 'v1.17.0', now: 'v1.18.0' },
    atMs: expect.any(Number),
    isMemoryKept: false,
  });

  expect(shown).toBe('firecrackerVersion changed (v1.17.0 → v1.18.0)');
});

test('it codes a wake that admission refused as no-room, with the refusal as its detail', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_RAM_BUDGET_MIB', '4096');

  const ctx = await setupTest({ hugePool: { totalMib: 3968, freeMib: 3968 } });
  const created = await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256 });

  await ctx.client.imps.sleep({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  const meta = await readSleepMeta(ctx.db, paths.impId);

  invariant(meta);

  const { hugePages: _, ...onHostPages } = meta;

  await seedSleepMeta(ctx.db, paths.impId, onHostPages);

  await ctx.client.imps.wake({ name: 'dev' });

  const logged = await ctx.readEventFallback();
  const shown = await ctx.readColdBootReason('dev');

  expect(logged).toStrictEqual({
    reason: {
      code: 'no-room',
      detail:
        "the imp's memory, at its max (256 MiB), is larger than the RAM budget outside the huge page pool (128 MiB)",
    },
    atMs: expect.any(Number),
    isMemoryKept: false,
  });

  expect(shown).toBe(
    "the imp's memory, at its max (256 MiB), is larger than the RAM budget outside the huge page pool (128 MiB), so it boots on the huge page pool",
  );
});

test('it codes a wake whose load failed as load-failed, with the failure and no OOM kill', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  ctx.fake.queue('wake', 'fail');

  await ctx.client.imps.wake({ name: 'dev' });

  const logged = await ctx.readEventFallback();
  const shown = await ctx.readColdBootReason('dev');

  expect(logged).toStrictEqual({
    reason: { code: 'load-failed', detail: 'wake failed: no agent', isOomKill: false },
    atMs: expect.any(Number),
    isMemoryKept: false,
  });

  expect(shown).toBe('wake failed: no agent');
});

test('it returns the wake grant before asking for a cold boot when lease setup fails', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '384');

  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256 });

  await ctx.client.imps.sleep({ name: 'dev' });

  const wake = ctx.loads.wakeVM;

  const wakeCall = spyOn(ctx.loads, 'wakeVM').mockImplementation((request) =>
    wake({ ...request, setUpLease: () => Promise.reject(new Error('lease setup failed')) }),
  );

  onTestFinished(() => {
    wakeCall.mockRestore();
  });

  await ctx.client.imps.wake({ name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');
  const usage = await ctx.governor.readUsage();

  expect({
    state: record?.state,
    reservedMib: usage.reservedMib,
    wakeOperations: await readOperationsOfKind(ctx.db, WAKE_KIND),
  }).toStrictEqual({
    state: 'running',
    reservedMib: 0,
    wakeOperations: [],
  });

  expect(ctx.fake.boots.map((boot) => boot.hostname)).toStrictEqual(['dev', 'dev']);
});

test.each([
  {
    how: 'refuses',
    answer: () => Promise.resolve(buildRefused('PRECONDITION_FAILED', 'no traffic for dev')),
    code: 'PRECONDITION_FAILED',
  },
  {
    how: 'throws',
    answer: () => Promise.reject(new Error('down')),
    code: 'SERVICE_UNAVAILABLE',
  },
])(
  'it keeps an imp asleep with its memory and no grant when a part $how at its wake, and wakes it from that memory once the part agrees',
  async (row) => {
    const answers: (() => ReturnType<NonNullable<StartHooks['beforeStart']>>)[] = [];

    const ctx = await setupTest({
      hooks: { beforeStart: () => answers.shift()?.() ?? Promise.resolve(null) },
    });

    await createReadyImp(ctx.client, { name: 'dev' });

    await ctx.client.imps.sleep({ name: 'dev' });

    answers.push(row.answer);

    const refused = ctx.client.imps.wake({ name: 'dev' });

    await expect(refused).rejects.toMatchObject({ code: row.code });

    const asleep = await readImpByName(ctx.db, 'dev');
    const usage = await ctx.governor.readUsage();

    const vms = ctx.fake.alive.size;

    await ctx.client.imps.wake({ name: 'dev' });

    const awake = await readImpByName(ctx.db, 'dev');

    expect({
      asleep: asleep?.state,
      reservedMib: usage.reservedMib,
      vms,
      awake: awake?.state,
      boots: ctx.fake.boots.length,
    }).toStrictEqual({ asleep: 'sleeping', reservedMib: 0, vms: 0, awake: 'running', boots: 1 });
  },
);

test.each([
  { how: 'woke from their memory', plans: [] },
  { how: 'booted fresh', plans: ['fail', 'fail', 'fail', 'fail'] },
] as const)(
  'it wakes a fifth imp while the hooks of four imps that $how still wait for their guests',
  async (row) => {
    const stalled = new Set<string>();

    const gate = Promise.withResolvers<void>();

    const ctx = await setupTest({
      hooks: {
        afterStart: (guest) => (stalled.has(guest.name) ? gate.promise : Promise.resolve()),
      },
    });

    const slow = ['a', 'b', 'c', 'd'];

    await Promise.all([...slow, 'fifth'].map((name) => createReadyImp(ctx.client, { name })));
    await Promise.all([...slow, 'fifth'].map((name) => ctx.client.imps.sleep({ name })));

    for (const name of slow) {
      stalled.add(name);
    }

    ctx.fake.queue('wake', ...row.plans);

    const wakes = Promise.all(slow.map((name) => ctx.client.imps.wake({ name })));

    await waitFor(async () => {
      const imps = await listImps(ctx.db);

      expect(imps.filter((imp) => imp.state === 'running')).toHaveLength(4);
    });

    const fifth = await waitForOutcome(ctx.client.imps.wake({ name: 'fifth' }), 2000);

    gate.resolve();

    const woken = await wakes;

    expect({ fifth, slow: woken.map((imp) => imp.state) }).toStrictEqual({
      fifth: 'done',
      slow: ['running', 'running', 'running', 'running'],
    });
  },
);

test('it returns the wake grant when the memory became unusable while the wake waited for its grant', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256 });

  await ctx.client.imps.sleep({ name: 'dev' });

  const wake = ctx.loads.wakeVM;

  const wakeCall = spyOn(ctx.loads, 'wakeVM').mockImplementation((request) => {
    invariant(request.memory);

    return wake({
      ...request,
      memory: { ...request.memory, systemDrivePath: `${ctx.dataDir}/gone.img` },
    });
  });

  onTestFinished(() => {
    wakeCall.mockRestore();
  });

  await ctx.client.imps.wake({ name: 'dev' });

  const logged = await ctx.readEventFallback();
  const usage = await ctx.governor.readUsage();

  expect({ reason: logged?.reason, reservedMib: usage.reservedMib }).toMatchObject({
    reason: { code: 'incompatible', part: 'systemDrive' },
    reservedMib: 0,
  });
});

test('it codes a wake whose load the memory limit killed as load-failed with an OOM kill', async () => {
  const ctx = await setupTest({ isJailed: true });
  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const gate = ctx.fake.hold('wake');

  ctx.fake.queue('wake', 'fail');

  const waking = ctx.client.imps.wake({ name: 'dev' });

  await gate.reached;

  ctx.stubCgroups.oomKills.set(created.id, 1);
  gate.release();

  await waking;

  const logged = await ctx.readEventFallback();

  expect(logged).toStrictEqual({
    reason: {
      code: 'load-failed',
      detail: 'wake failed: no agent',
      isOomKill: true,
    },
    atMs: expect.any(Number),
    isMemoryKept: false,
  });
});

test('it codes a wake that lands on another agent as wrong-guest', async () => {
  const ctx = await setupTest();
  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  const meta = await readSleepMeta(ctx.db, paths.impId);

  invariant(meta);

  await seedSleepMeta(ctx.db, paths.impId, { ...meta, agentVersion: '0.0.1' });

  await ctx.client.imps.wake({ name: 'dev' });

  const imp = await readImpByName(ctx.db, 'dev');
  const logged = await ctx.readEventFallback();
  const shown = await ctx.readColdBootReason('dev');

  expect(imp?.state).toBe('running');

  expect(logged).toStrictEqual({
    reason: {
      code: 'wrong-guest',
      detail: `the agent answered as ${STUB_AGENT_VERSION}, not 0.0.1`,
    },
    atMs: expect.any(Number),
    isMemoryKept: false,
  });

  expect(shown).toBe(`the agent answered as ${STUB_AGENT_VERSION}, not 0.0.1`);
});

test('it leaves the fallback out of a wake that restored its memory', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });

  const woke = await ctx.readWokeDetails();
  const shown = await ctx.readColdBootReason('dev');

  expect(woke.map((detail) => detail?.fallback)).toStrictEqual([undefined]);
  expect(shown).toBeUndefined();
});

test('it clears the cold boot reason from the status once the imp sleeps and wakes again', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  ctx.fake.queue('wake', 'fail');

  await ctx.client.imps.wake({ name: 'dev' });
  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });

  const woke = await ctx.readWokeDetails();
  const shown = await ctx.readColdBootReason('dev');

  expect(woke.map((detail) => detail?.fallback)).toStrictEqual([undefined]);
  expect(shown).toBeUndefined();
});

test('it keeps the imp asleep while a fresh guest boots after a load that never resumed', async () => {
  const ctx = await setupTest();
  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, '');

  ctx.fake.queue('wake', 'fail');

  const admit = ctx.governor.admit.bind(ctx.governor);
  const hasMemoryAtAdmission: boolean[] = [];

  const spy = spyOn(ctx.governor, 'admit').mockImplementation((request) => {
    hasMemoryAtAdmission.push(existsSync(paths.memFile));

    return admit(request);
  });

  onTestFinished(() => {
    spy.mockRestore();
  });

  const loadGate = ctx.fake.hold('wake');
  const bootGate = ctx.fake.hold('boot');
  const waking = ctx.client.imps.wake({ name: 'dev' });

  await loadGate.reached;

  const hasSnapshotBeforeLoad = existsSync(paths.snapshotDir);

  loadGate.release();

  await bootGate.reached;

  const imp = await readImpByName(ctx.db, 'dev');

  expect({
    hasSnapshotBeforeLoad,
    hasMemoryAtAdmission,
    state: imp?.state,
    hasSnapshot: existsSync(paths.snapshotDir),
  }).toStrictEqual({
    hasSnapshotBeforeLoad: true,
    hasMemoryAtAdmission: [true, true],
    state: 'sleeping',
    hasSnapshot: false,
  });

  bootGate.release();

  await waking;
});

test('it writes no stopped event for a load that never resumed', async () => {
  const ctx = await setupTest();
  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, '');

  ctx.fake.queue('wake', 'fail');

  await ctx.client.imps.wake({ name: 'dev' });

  const stopped = await ctx.readStoppedEvents();

  expect(stopped).toStrictEqual([]);
});

test('it writes a stopped event for a wake that landed on another agent', async () => {
  const ctx = await setupTest();
  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  const meta = await readSleepMeta(ctx.db, paths.impId);

  invariant(meta);

  await seedSleepMeta(ctx.db, paths.impId, { ...meta, agentVersion: '0.0.1' });

  await ctx.client.imps.wake({ name: 'dev' });

  const stopped = await ctx.readStoppedEvents();

  expect(stopped).toHaveLength(1);
});

test('it marks the next cold boot of an imp as a wake fallback when a wake fails after its resume', async () => {
  const ctx = await setupTest();
  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  const meta = await readSleepMeta(ctx.db, paths.impId);

  invariant(meta);

  await seedSleepMeta(ctx.db, paths.impId, { ...meta, agentVersion: '0.0.1' });

  const bootGate = ctx.fake.hold('boot');
  const waking = ctx.client.imps.wake({ name: 'dev' });

  await bootGate.reached;

  const row = await ctx.db
    .selectFrom('imps')
    .select(['state', 'next_boot_cause'])
    .where('id', '=', created.id)
    .executeTakeFirstOrThrow();

  expect(row).toStrictEqual({ state: 'stopped', next_boot_cause: 'wake_fallback' });

  bootGate.release();

  await waking;
});

test('it records the survivor of a fallback boot in the row of the imp', async () => {
  const setups = [
    () => Promise.resolve(),
    () => Promise.reject(new VmSurvivedError(777, 'still runs', 'v_survivor')),
  ];

  const ctx = await setupTest({
    taps: {
      setupTap: () => setups.shift()?.() ?? Promise.resolve(),
      removeTap: () => Promise.resolve(),
      readMac: () => null,
    },
  });

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.restartImpd({ ...ctx.readIdentity(), firecrackerVersion: 'v1.18.0' });

  const waking = ctx.client.imps.wake({ name: 'dev' });

  await Promise.allSettled([waking]);

  const imp = await readImpByName(ctx.db, 'dev');

  expect({ state: imp?.state, vmId: imp?.vmId }).toStrictEqual({
    state: 'error',
    vmId: 'v_survivor',
  });
});

test('it binds the system drive and the memory files of the sleep into the jail of a wake', async () => {
  const ctx = await setupTest({ isJailed: true });
  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const meta = await readSleepMeta(ctx.db, created.id);
  const memory = await readSleepFiles(ctx, created.id);

  invariant(typeof meta?.systemDrivePath === 'string');
  invariant(memory);

  await ctx.client.imps.wake({ name: 'dev' });

  expect(ctx.fake.wakePlans.map((plan) => plan.readOnlyFiles)).toStrictEqual([
    [meta.systemDrivePath, memory.vmstate, memory.memFile],
  ]);
});

test('it fails a wake whose lease was released after its launch, and keeps the memory and boots nothing fresh', async () => {
  const killer = buildOperationKiller({
    stopAt: 1,
    moment: 'after-commit',
    step: { kind: WAKE_KIND, name: 'loadMemory', state: 'running' },
  });

  const ctx = await setupTest({ wrapDatabase: killer.wrap });
  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const lease = await ctx.imps.guestNetwork.readImpLease(created.id);

  invariant(lease);

  const bootsBefore = ctx.fake.boots.length;
  const trace = buildOperationTrace(ctx.db);
  const waking = ctx.client.imps.wake({ name: 'dev' });

  const ended = await Promise.race([
    waking.then(() => 'woke'),
    killer.stopped.then(() => 'killed'),
  ]);

  invariant(ended === 'killed', 'the wake ran to its end before a kill cut it');

  expect(trace.read()).toStrictEqual({
    writes: [
      'vm.wake queued',
      'vm.wake running, launch running',
      'launch undo',
      'launch succeeded, loadMemory running',
    ],
    rolledBack: [],
  });

  expect({ vms: ctx.fake.alive.size, loads: ctx.fake.loads.length }).toStrictEqual({
    vms: 1,
    loads: 0,
  });

  await ctx.imps.guestNetwork.releaseSlot(lease);
  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');
  const tagged = await readTaggedArtifact(ctx.db, buildSleepTag(created.id));

  expect({
    state: imp?.state,
    vmId: imp?.vmId,
    hasSleepTag: tagged !== undefined,
    vms: ctx.fake.alive.size,
    freshBoots: ctx.fake.boots.length - bootsBefore,
  }).toStrictEqual({ state: 'sleeping', vmId: null, hasSleepTag: true, vms: 0, freshBoots: 0 });
});

test('it sets the slot up once, in the fresh boot, for a wake whose memory the host cannot load', async () => {
  const setups: string[] = [];

  const ctx = await setupTest({
    taps: {
      setupTap: (address) => {
        setups.push(address.tap);

        return Promise.resolve();
      },
      removeTap: () => Promise.resolve(),
      readMac: () => null,
    },
  });

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.restartImpd({ ...ctx.readIdentity(), firecrackerVersion: 'v1.18.0' });

  const setupsBefore = setups.length;

  await ctx.client.imps.wake({ name: 'dev' });

  expect(setups.length - setupsBefore).toBe(1);
});

test('it boots fresh when the tap setup of a wake that could restore fails once', async () => {
  const setups = [() => Promise.resolve(), () => Promise.reject(new Error('cannot create tap'))];

  const ctx = await setupTest({
    taps: {
      setupTap: () => setups.shift()?.() ?? Promise.resolve(),
      removeTap: () => Promise.resolve(),
      readMac: () => null,
    },
  });

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });

  const fallback = await ctx.readEventFallback();

  expect(fallback).toMatchObject({ reason: { code: 'load-failed', detail: 'cannot create tap' } });
});

// A wake makes 9 operation writes. One falls between each two driver calls of its steps, so a cut on
// each side of every write is a cut on each side of every call.
test.each([
  { moment: 'before-commit', stop: 1, state: 'sleeping', vms: 0 },
  { moment: 'after-commit', stop: 1, state: 'running', vms: 1 },
  { moment: 'before-commit', stop: 2, state: 'running', vms: 1 },
  { moment: 'after-commit', stop: 2, state: 'running', vms: 1 },
  { moment: 'before-commit', stop: 3, state: 'running', vms: 1 },
  { moment: 'after-commit', stop: 3, state: 'running', vms: 1 },
  { moment: 'before-commit', stop: 4, state: 'running', vms: 1 },
  { moment: 'after-commit', stop: 4, state: 'running', vms: 1 },
  { moment: 'before-commit', stop: 5, state: 'running', vms: 1 },
  { moment: 'after-commit', stop: 5, state: 'running', vms: 1 },
  { moment: 'before-commit', stop: 6, state: 'running', vms: 1 },
  { moment: 'after-commit', stop: 6, state: 'running', vms: 1 },
  { moment: 'before-commit', stop: 7, state: 'running', vms: 1 },
  { moment: 'after-commit', stop: 7, state: 'running', vms: 1 },
  { moment: 'before-commit', stop: 8, state: 'running', vms: 1 },
  { moment: 'after-commit', stop: 8, state: 'running', vms: 1 },
  { moment: 'before-commit', stop: 9, state: 'running', vms: 1 },
  { moment: 'after-commit', stop: 9, state: 'running', vms: 1 },
] as const)(
  'it wakes an imp once, from its memory, when impd dies in write $stop $moment of its wake',
  async (row) => {
    const killer = buildOperationKiller({ stopAt: 'unarmed', moment: row.moment });

    const ctx = await setupTest({ wrapDatabase: killer.wrap });

    await createReadyImp(ctx.client, { name: 'dev' });

    await ctx.client.imps.sleep({ name: 'dev' });

    const bootsBeforeWake = ctx.fake.boots.length;
    const trace = buildOperationTrace(ctx.db);

    killer.arm(row.stop);

    ignoreRejection(
      ctx.client.imps.wake({ name: 'dev' }),
      'the test replaces impd during this call, and reads what the next impd finds',
    );

    await killer.stopped;

    const writes = [
      'vm.wake queued',
      'vm.wake running, launch running',
      'launch undo',
      'launch succeeded, loadMemory running',
      'loadMemory undo',
      'loadMemory succeeded, resume running',
      'resume succeeded, waitForGuest running',
      'waitForGuest succeeded',
      'vm.wake succeeded',
    ];

    expect(trace.read()).toStrictEqual({
      writes: writes.slice(0, row.stop),
      rolledBack: row.moment === 'before-commit' ? [row.stop] : [],
    });

    await ctx.restartImpd();
    await ctx.imps.waitForLifecycle();

    const settled = await readImpByName(ctx.db, 'dev');

    expect({
      state: settled?.state,
      error: settled?.error,
      vms: ctx.fake.alive.size,
      broken: await readBrokenInvariants(ctx, true),
    }).toStrictEqual({ state: row.state, error: null, vms: row.vms, broken: [] });

    await ctx.client.imps.wake({ name: 'dev' });

    const woken = await readImpByName(ctx.db, 'dev');

    expect({
      state: woken?.state,
      wakes: woken?.wakeCount,
      boots: ctx.fake.boots.length - bootsBeforeWake,
      vms: ctx.fake.alive.size,
      broken: await readBrokenInvariants(ctx, true),
    }).toStrictEqual({ state: 'running', wakes: 1, boots: 0, vms: 1, broken: [] });
  },
);

// The wake's first write of the row spends the memory. The second says that the guest is gone.
test('it stops an imp whose wake failed after its resume when impd dies before it writes the row', async () => {
  const killer = buildOperationKiller({
    stopAt: 'unarmed',
    moment: 'before-commit',
    table: 'imps',
  });

  const ctx = await setupTest({ wrapDatabase: killer.wrap });
  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const log = buildStatementLog(ctx.db);

  killer.arm(2);

  const meta = await readSleepMeta(ctx.db, created.id);

  invariant(meta);

  // the guest that resumes answers as another agent, so its wake fails after the resume
  await seedSleepMeta(ctx.db, created.id, { ...meta, agentVersion: '0.0.1' });

  const head = await ctx.db.log.readHead();

  ignoreRejection(
    ctx.client.imps.wake({ name: 'dev' }),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await killer.stopped;

  const transaction = log.statements.slice(log.statements.lastIndexOf('begin'));

  expect({
    spent: log.readWriteTransaction('imps').at(-1),
    stopped: collectWriteTransaction(transaction, 'imps').at(-1),
    released: collectWriteTransaction(transaction, 'file_holds').at(-1),
  }).toStrictEqual({ spent: 'commit', stopped: 'rollback', released: 'rollback' });

  // the restart knows by this hold that a guest ran from the memory
  const heldAtCut = await readHeldArtifacts(ctx.db, `imp:${created.id}`, 'sleep');

  await ctx.restartImpd();

  const events = await readLoggedEvents(ctx.db, head);

  const changes = events.flatMap((event) =>
    event.ev === 'ImpChanged' ? [[event.reason, event.imp.state]] : [],
  );

  expect({ held: heldAtCut.length, changes }).toStrictEqual({
    held: 1,
    changes: [['repaired', 'stopped']],
  });
});

test('it boots cold from memory that was used, though the database says it wasn’t, on a copy from before the wake', async () => {
  const copy: { db?: LoggedDatabase } = {};

  const ctx = await setupTest({ wrapDatabase: (db) => copy.db ?? db });

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const bytes = ctx.db.sqlite.serialize();

  await ctx.client.imps.wake({ name: 'dev' });

  const path = `${ctx.dataDir}/copy.sqlite`;

  await Bun.write(path, bytes);

  const restored = await openDatabaseFile(path, ctx.now);

  onTestFinished(() => restored.destroy());

  copy.db = restored;

  // the host died with the guest
  ctx.fake.alive.clear();

  const bootsBeforeRestart = ctx.fake.boots.length;

  await ctx.restartImpd();
  await ctx.client.imps.wake({ name: 'dev' });

  const woken = await readImpByName(restored, 'dev');

  expect({
    state: woken?.state,
    boots: ctx.fake.boots.length - bootsBeforeRestart,
    vms: ctx.fake.alive.size,
  }).toStrictEqual({ state: 'running', boots: 1, vms: 1 });
});

// A copy taken at one of these writes has the wake still open, before its resume spends the memory.
test.each([
  { stop: 1, state: 'queued' },
  { stop: 2, state: 'running' },
  { stop: 3, state: 'running' },
  { stop: 4, state: 'running' },
  { stop: 5, state: 'running' },
] as const)(
  'it boots cold from memory that was used, though the database says it wasn’t, on a copy from write $stop of the wake',
  async (row) => {
    const copy: { db?: LoggedDatabase; bytes?: Buffer; cut?: ReturnType<typeof trace.read> } = {};

    const watcher = buildOperationKiller({
      stopAt: 'unarmed',
      moment: 'after-commit',
      pauseAfterCommit: () => {
        copy.cut = trace.read();
        copy.bytes = ctx.db.sqlite.serialize();

        return Promise.resolve();
      },
    });

    const ctx = await setupTest({ wrapDatabase: (db) => copy.db ?? watcher.wrap(db) });

    await createReadyImp(ctx.client, { name: 'dev' });

    await ctx.client.imps.sleep({ name: 'dev' });

    const trace = buildOperationTrace(ctx.db);

    watcher.arm(row.stop);

    await ctx.client.imps.wake({ name: 'dev' });

    const writes = [
      'vm.wake queued',
      'vm.wake running, launch running',
      'launch undo',
      'launch succeeded, loadMemory running',
      'loadMemory undo',
      'loadMemory succeeded, resume running',
      'resume succeeded, waitForGuest running',
      'waitForGuest succeeded',
      'vm.wake succeeded',
    ];

    expect(copy.cut).toStrictEqual({ writes: writes.slice(0, row.stop), rolledBack: [] });
    expect(trace.read()).toStrictEqual({ writes, rolledBack: [] });

    expect({ loads: ctx.fake.loads.length, vms: ctx.fake.alive.size }).toStrictEqual({
      loads: 1,
      vms: 1,
    });

    invariant(copy.bytes !== undefined);

    const path = `${ctx.dataDir}/copy.sqlite`;

    await Bun.write(path, copy.bytes);

    const restored = await openDatabaseFile(path, ctx.now);

    onTestFinished(() => restored.destroy());

    const [wake] = await readOperationsOfKind(restored, WAKE_KIND);

    expect(wake?.state).toBe(row.state);

    copy.db = restored;

    // the host died with the guest
    ctx.fake.alive.clear();

    const bootsBeforeRestart = ctx.fake.boots.length;

    await ctx.restartImpd();
    await ctx.imps.waitForLifecycle();
    await ctx.client.imps.wake({ name: 'dev' });

    const woken = await readImpByName(restored, 'dev');

    expect({
      state: woken?.state,
      boots: ctx.fake.boots.length - bootsBeforeRestart,
      vms: ctx.fake.alive.size,
    }).toStrictEqual({ state: 'running', boots: 1, vms: 1 });
  },
);

// The guest may write its disk once its resume begins, so from there on its memory is never loaded
// again.
test.each([
  { stop: 1, vms: 0, loads: 0, boots: 0 },
  { stop: 2, vms: 0, loads: 0, boots: 0 },
  { stop: 3, vms: 0, loads: 0, boots: 0 },
  { stop: 4, vms: 1, loads: 0, boots: 0 },
  { stop: 5, vms: 1, loads: 0, boots: 0 },
  { stop: 6, vms: 1, loads: 1, boots: 1 },
  { stop: 7, vms: 1, loads: 1, boots: 1 },
  { stop: 8, vms: 1, loads: 1, boots: 1 },
  { stop: 9, vms: 1, loads: 1, boots: 1 },
] as const)(
  'it boots an imp cold $boots times when the host dies after write $stop of its wake',
  async (row) => {
    const killer = buildOperationKiller({
      stopAt: 'unarmed',
      moment: 'after-commit',
    });

    const ctx = await setupTest({ wrapDatabase: killer.wrap });

    await createReadyImp(ctx.client, { name: 'dev' });

    await ctx.client.imps.sleep({ name: 'dev' });

    const bootsBeforeWake = ctx.fake.boots.length;
    const trace = buildOperationTrace(ctx.db);

    killer.arm(row.stop);

    ignoreRejection(
      ctx.client.imps.wake({ name: 'dev' }),
      'the test replaces impd during this call, and reads what the next impd finds',
    );

    await killer.stopped;

    const writes = [
      'vm.wake queued',
      'vm.wake running, launch running',
      'launch undo',
      'launch succeeded, loadMemory running',
      'loadMemory undo',
      'loadMemory succeeded, resume running',
      'resume succeeded, waitForGuest running',
      'waitForGuest succeeded',
      'vm.wake succeeded',
    ];

    expect(trace.read()).toStrictEqual({ writes: writes.slice(0, row.stop), rolledBack: [] });

    expect({ vms: ctx.fake.alive.size, loads: ctx.fake.loads.length }).toStrictEqual({
      vms: row.vms,
      loads: row.loads,
    });

    ctx.fake.alive.clear();

    await ctx.restartImpd();
    await ctx.imps.waitForLifecycle();
    await ctx.client.imps.wake({ name: 'dev' });

    const woken = await readImpByName(ctx.db, 'dev');

    expect({
      state: woken?.state,
      boots: ctx.fake.boots.length - bootsBeforeWake,
      vms: ctx.fake.alive.size,
      broken: await readBrokenInvariants(ctx, true),
    }).toStrictEqual({ state: 'running', boots: row.boots, vms: 1, broken: [] });
  },
);
