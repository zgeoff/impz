import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readOpenOperations, readOperationsOfKind } from '@impz/durable';
import { runCommand } from '@impz/process-bun';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection } from '@zgeoff/std';
import { updateEnv, waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { getStubPid } from '../../test-utils/core/get-stub-pid';
import { readBrokenInvariants } from '../../test-utils/core/read-broken-invariants';
import { buildOperationKiller } from '../../test-utils/platform/build-operation-killer';
import { buildOperationTrace } from '../../test-utils/platform/build-operation-trace';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { buildStubCpuCgroups } from '../../test-utils/vm/build-stub-cpu-cgroups';
import { createTestVmRuntime } from '../../test-utils/vm/create-test-vm-runtime';
import { readSleepMeta } from '../../test-utils/vm/read-sleep-meta';
import { readStoredArtifactKeys } from '../../test-utils/vm/read-stored-artifact-keys';
import { baseLostFile } from '../../vm/runtime/base-lost-file';
import { buildImpPaths } from '../../vm/storage/build-imp-paths';
import { buildStagedArtifactId } from '../../vm/storage/build-staged-artifact-id';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { isArrivalFinalKey } from '../drivers/disk/build-arrival-keys';
import type { LoggedDatabase } from '../events/open-imp-database';
import { readImpEventsAfter } from '../events/read-imp-events-after';
import { readImpByName } from '../rows/list-imps';
import { CAPTURE_KIND } from './read-open-captures';

interface TestOptions {
  readonly frozenClockMs?: number;
  readonly wrapDatabase?: (db: LoggedDatabase) => LoggedDatabase;
  readonly env?: NodeJS.ProcessEnv;
  readonly createStorage?: (dataDir: string) => StorageBackend;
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
    ...(options.createStorage !== undefined && { createStorage: options.createStorage }),
    ...(options.frozenClockMs !== undefined && { frozenClockMs: options.frozenClockMs }),
  });

  ctx.fake.agent.version = '0.22.0';

  await ctx.createTestImage('ubuntu');

  const readSource = async () => {
    const imp = await readImpByName(ctx.db, 'dev');

    invariant(imp);

    return imp;
  };

  const forkDev = () => ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });

  // three tries of an undo that can neither resume the paused guest nor stop it
  const queueFailedUndo = () => {
    ctx.fake.queue('guestResume', 'fail', 'fail', 'fail');
    ctx.fake.queue('stop', 'fail', 'fail', 'fail');
  };

  return Object.assign(ctx, {
    cgroups,
    taint,
    readSource,
    forkDev,
    queueFailedUndo,
    readCapture: async () => {
      const [capture] = await readOperationsOfKind(ctx.db, CAPTURE_KIND);

      invariant(capture);

      return capture;
    },

    // leaves the capture of a fork parked, with the source still paused
    interruptFork: async () => {
      const held = ctx.fake.hold('sleep');

      ignoreRejection(forkDev(), 'restart cuts the fork');

      await held.reached;

      queueFailedUndo();

      await ctx.restartImpd();
    },

    // a source that has slept and woken, so it tracks dirty pages
    createWokenDev: async () => {
      await createReadyImp(ctx.client, { name: 'dev' });

      await ctx.client.imps.sleep({ name: 'dev' });
      await ctx.client.imps.wake({ name: 'dev' });
    },
    snapshot: {
      sleep: () => ctx.client.imps.sleep({ name: 'dev' }),
      fork: forkDev,
    },
    readOperationHolders: async () => {
      const rows = await ctx.db
        .selectFrom('file_holds')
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

test('it takes the memory in the step that copies the disk, and leaves no holder and an unpaused source', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.createWokenDev();

  const source = await ctx.readSource();

  const snapshots = ctx.fake.snapshotTypes.length;
  const trace = buildOperationTrace(ctx.db);

  await ctx.forkDev();

  const completed = trace.read();

  const sourceAfter = await ctx.readSource();
  const copy = await readImpByName(ctx.db, 'copy');
  const capture = await ctx.readCapture();

  expect({
    writes: completed.writes.length,
    rolledBack: completed.rolledBack,
    snapshots: ctx.fake.snapshotTypes.length - snapshots,
    marker: await ctx.readMarker(source.id),
    source: sourceAfter.state,
    copy: copy?.state,
    broken: await readBrokenInvariants(ctx, true),
    steps: capture.steps.map((step) => step.name),
    state: capture.state,
    holders: await ctx.readOperationHolders(),
    vm: await ctx.readSourceVmState(),
  }).toStrictEqual({
    writes: 15,
    rolledBack: [],
    snapshots: 1,
    marker: true,
    source: 'running',
    copy: 'sleeping',
    broken: [],
    steps: ['stage', 'commit'],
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

test.each([
  { name: 'fails', vmmPid: 4242, calls: ['set up v_one', 'run', 'forget v_one'] },
  { name: 'finds no process', vmmPid: null, calls: [] },
])('#runLive leaves no cgroup behind when a capture $name', async (row) => {
  const host = createTestVmRuntime();
  const handle = host.writeGroup('vm', 'v_one', row.vmmPid, host.placement.jailUid);

  const captured = host.runtime.runLive(handle, host.placement, () => {
    host.cgroupCalls.push('run');

    return Promise.reject(new Error('the disk is full'));
  });

  await expect(captured).rejects.toThrow();

  expect(host.cgroupCalls).toStrictEqual([...row.calls]);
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
    await using stack = new AsyncDisposableStack();

    const killer = buildOperationKiller({ stopAt: 'unarmed', moment: row.moment });

    const ctx = await setupTest(stack, { wrapDatabase: killer.wrap });

    await ctx.createWokenDev();

    const source = await ctx.readSource();

    const snapshotsBefore = ctx.fake.snapshotTypes.length;
    const callsBefore = ctx.cgroups.calls.length;
    const trace = buildOperationTrace(ctx.db);

    killer.arm(row.stop);

    const forking = Promise.allSettled([ctx.forkDev()]);

    const ended = await Promise.race([
      killer.stopped.then(() => 'cut' as const),
      forking.then(() => 'finished' as const),
    ]);

    const writes = [
      'files.capture queued',
      'files.capture running, stage running',
      'stage replace undo',
      'stage replace undo',
      'stage succeeded',
      'commit running',
      'commit succeeded',
      'files.capture succeeded',
      'imp.new queued',
      'imp.new running, disk running',
      'disk succeeded, boot running',
      'boot succeeded',
      'finish running',
      'finish succeeded',
      'imp.new succeeded',
    ];

    // Both undo records leave the stage running. Only the second follows the limit lift.
    const lifted = ctx.cgroups.calls.slice(callsBefore).includes(`lift memory ${source.id}`);

    expect({ ...trace.read(), lifted }).toStrictEqual({
      lifted: row.stop >= 4,
      writes: writes.slice(0, row.stop),
      rolledBack: row.moment === 'before-commit' ? [row.stop] : [],
    });

    await ctx.restartImpd();

    // impd serves before the create of the fork ends
    await waitFor(async () => {
      const open = await readOpenOperations(ctx.db);

      expect(open).toBeEmpty();
    });

    const copy = await readImpByName(ctx.db, 'copy');

    const hasWritten = ctx.fake.snapshotTypes.length > snapshotsBefore;

    const sourceAfter = await ctx.readSource();
    const hasMarker = await ctx.readMarker(source.id);

    expect({
      ended,
      source: sourceAfter.state,
      vm: await ctx.readSourceVmState(),
      isGrouped: ctx.cgroups.readGroup(source.id) !== null,

      // a restart leaves the fork whole, or no row of it
      copy: copy?.state ?? 'none',
      hasMarker,
      holders: await ctx.readOperationHolders(),
      broken: await readBrokenInvariants(ctx, true),
    }).toStrictEqual({
      ended: 'cut',
      source: 'running',
      vm: 'Running',
      isGrouped: true,
      copy: expect.stringMatching(/^(?:none|sleeping)$/u),
      hasMarker: hasWritten,
      holders: [],
      broken: [],
    });
  },
);

test('it keeps the same VM parked through two restarts when an undo can neither resume nor stop it', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.createWokenDev();

  const source = await ctx.readSource();

  await ctx.interruptFork();

  ctx.queueFailedUndo();

  await ctx.restartImpd();

  const recovered = await ctx.readSource();
  const capture = await ctx.readCapture();
  const seen = await ctx.client.operations.get({ id: capture.id });
  const phase = await ctx.readSourceVmState();

  expect({
    state: recovered.state,
    vmId: recovered.vmId,
    phase,
    stored: capture.state,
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
    data: { operationID: capture.id },
  });
});

test('it stops the source VM before ending its parked capture when the source is removed', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.createWokenDev();
  await ctx.interruptFork();
  await ctx.client.imps.remove({ name: 'dev' });

  const capture = await ctx.readCapture();
  const source = await readImpByName(ctx.db, 'dev');

  expect([source, ctx.fake.alive.size, capture.state]).toStrictEqual([undefined, 0, 'failed']);
});

test('it leaves no saved files of a parked capture when the source is removed', async () => {
  await using stack = new AsyncDisposableStack();

  const disk = { isBroken: false };

  const ctx = await setupTest(stack, {
    createStorage: (dataDir) => {
      const backend = createXfsBackend({
        run: runCommand,
        now: Date.now,
        dataDir,
        cloneFile: (source, target) => copyFile(source, target),
      });

      return {
        ...backend,

        // the memory has its final key by the time that the disk gets one
        renameArtifact: async (from, to) => {
          if (isArrivalFinalKey(to)) {
            disk.isBroken = true;
            throw new Error('the storage is temporarily busy');
          }

          await backend.renameArtifact(from, to);
        },
        removeArtifact: async (key) => {
          if (disk.isBroken) {
            throw new Error('the storage is temporarily busy');
          }

          await backend.removeArtifact(key);
        },
      };
    },
  });

  await ctx.createWokenDev();

  const before = readStoredArtifactKeys(ctx.dataDir);

  await expect(ctx.forkDev()).rejects.toMatchObject({ code: 'PARKED' });

  const work = await ctx.readCapture();

  invariant(readStoredArtifactKeys(ctx.dataDir).includes(buildStagedArtifactId('sleep', work.id)));

  disk.isBroken = false;

  await ctx.client.imps.remove({ name: 'dev' });

  const added = readStoredArtifactKeys(ctx.dataDir).filter((key) => !before.includes(key));

  const capture = await ctx.readCapture();

  expect({ added, capture: capture.state }).toStrictEqual({ added: [], capture: 'failed' });
});

test('it stops a source whose resume fails but whose stop succeeds on a minute retry', async () => {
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

  expect(ctx.fake.removedJails).toContain(after.id);
  expect(ctx.cgroups.listGroups()).not.toContain(after.id);
  expect([after.state, after.vmId, ctx.fake.alive.size]).toStrictEqual(['stopped', null, 0]);
});

test('it keeps a capture parked until admission lets the same source resume on a minute retry', async () => {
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
  const capture = await ctx.readCapture();

  expect([after.state, after.vmId, phase, capture.state, ctx.fake.alive.size]).toStrictEqual([
    'running',
    source.vmId,
    'Running',
    'failed',
    1,
  ]);
});

test('it asks no admission for a source that had resumed when a restart cut the capture', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');
  updateEnv('IMP_RAM_BUDGET_MIB', '4096');

  const pool = { totalMib: 4096, freeMib: 4096 };

  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack, { env: readImpEnv(), readHugePagePool: () => ({ ...pool }) });

  await ctx.createWokenDev();

  const source = await ctx.readSource();

  const flush = ctx.fake.holdCall('finishMemory', 'before');

  ignoreRejection(ctx.forkDev(), 'the test replaces impd during this call');

  await flush.reached;

  pool.freeMib = 1;

  const lines = captureImpdLogs();
  const restarting = ctx.restartImpd();

  flush.release();

  await restarting;

  const after = await ctx.readSource();
  const capture = await ctx.readCapture();

  expect({
    capture: capture.state,
    source: after.state,
    vmId: after.vmId,
    phase: await ctx.readSourceVmState(),
    refusals: lines.filter((line) => line.includes('could not admit its paused VM')),
    copy: await readImpByName(ctx.db, 'copy'),
  }).toStrictEqual({
    capture: 'failed',
    source: 'running',
    vmId: source.vmId,
    phase: 'Running',
    refusals: [],
    copy: undefined,
  });
});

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
  'it never resumes the capture after removal commits its %s step',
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

    const abandoned = await ctx.readCapture();

    await ctx.restartImpd();
    await ctx.impd.imps.waitForLifecycle();

    const source = await readImpByName(ctx.db, 'dev');
    const removals = await readOperationsOfKind(ctx.db, 'imp.remove');

    expect([
      abandoned.state,
      source,
      ctx.fake.alive.size,
      removals.map((entry) => entry.state),
    ]).toStrictEqual(['failed', undefined, 0, ['succeeded']]);
  },
);

test('it retries a capture whose source was left in error with a surviving VM', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.createWokenDev();

  ctx.fake.queue('sleep', 'fail');
  ctx.queueFailedUndo();

  await expect(ctx.forkDev()).rejects.toMatchObject({ code: 'PARKED' });

  const before = await ctx.readSource();

  ctx.advance(60_000);

  await waitFor(() => {
    expect(ctx.impd.governed.operations.listParked()).toStrictEqual([]);
  });

  await ctx.imps.waitForLifecycle();

  const capture = await ctx.readCapture();

  expect([before.state, ctx.fake.alive.size, capture.state]).toStrictEqual(['error', 0, 'failed']);
});

test('it keeps the source charged against the huge page pool while its capture is parked', async () => {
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

  pool.freeMib = 1024;

  await expect(ctx.client.imps.wake({ name: 'peer' })).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
  });
});

test('it records only the OOM stop when the source dies while its capture waits', async () => {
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
