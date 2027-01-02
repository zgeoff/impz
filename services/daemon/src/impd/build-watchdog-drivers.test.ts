import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readOpenOperations } from '@impz/durable';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { startInMemoryMetrics } from '@impz/shared/test-utils/start-in-memory-metrics';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection, toSettledResult } from '@zgeoff/std';
import { updateEnv, waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import type { ArtifactKind } from '../core/files/artifacts/types';
import { REMOVE_KIND } from '../core/life/remove/read-open-removals';
import { readImpById, readImpByName } from '../core/rows/list-imps';
import { listColdBoots } from '../core/state/list-cold-boots';
import { getStubPid } from '../test-utils/core/get-stub-pid';
import { readBrokenInvariants } from '../test-utils/core/read-broken-invariants';
import { buildOperationKiller } from '../test-utils/platform/build-operation-killer';
import { buildOperationTrace } from '../test-utils/platform/build-operation-trace';
import { captureImpdLogs } from '../test-utils/platform/capture-impd-logs';
import { seedAwakeUntil } from '../test-utils/platform/seed-awake-until';
import { readArtifactHolders } from '../test-utils/vm/read-artifact-holders';
import { readArtifacts } from '../test-utils/vm/read-artifacts';
import { runArtifactRetention } from '../test-utils/vm/run-artifact-retention';

async function setupTest(options: Pick<TestImpdOptions, 'wrapDatabase'> = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const kernelDir = mkdtempSync(join(tmpdir(), 'imp-kernel-'));

  stack.defer(() => {
    rmSync(kernelDir, { recursive: true, force: true });
  });

  const kernelFiles = {
    taintPath: join(kernelDir, 'tainted'),
    bootIdPath: join(kernelDir, 'boot_id'),
    kmsgPath: join(kernelDir, 'kmsg'),
    pidNamespacePath: join(kernelDir, 'pid'),
  };

  writeFileSync(kernelFiles.taintPath, '0\n');
  writeFileSync(kernelFiles.bootIdPath, '0e7c5a91-3d2b-4f86-b1a4-9c8e7d6f5a43\n');

  const harness = await startTestImpd(stack, {
    env: readImpEnv(),
    frozenClockMs: Date.UTC(2026, 0, 1),
    kernelFiles,
    ...options,
  });

  const watchdog = harness.impd.watchdog;

  invariant(watchdog);

  // the guest fails to answer until the watchdog acts, 11 seconds later
  const followSilence = async (name: string) => {
    const imp = await readImpByName(harness.db, name);

    // of the impd that runs now, which a restart replaces
    const current = harness.impd.watchdog;

    invariant(imp && current);

    current.follow({ ...imp, vmID: imp.vmId }, { kind: 'silent' });
    harness.advance(11_000);
    harness.fake.queue('agentReady', 'fail', 'fail');
    current.follow({ ...imp, vmID: imp.vmId }, { kind: 'silent' });

    await current.settle();
  };

  // the disk and the memory that the watchdog holds for an imp
  const readKept = async (id: string) => {
    const artifacts = await readArtifacts(harness.db);

    const holders = await Promise.all(
      artifacts.map((artifact) => readArtifactHolders(harness.db, artifact.id)),
    );

    return artifacts.filter((_, index) => holders[index]?.includes(`watchdog:${id}`) === true);
  };

  return Object.assign(harness, { watchdog, kernelFiles, followSilence, readKept });
}

test('it marks since when the agent is silent and keeps the imp running under report', async () => {
  updateEnv('IMP_WATCHDOG_ACTION', 'report');
  updateEnv('IMP_WATCHDOG_TIMEOUT_S', '10');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const created = await readImpByName(ctx.db, 'dev');

  invariant(typeof created?.vmId === 'string');

  ctx.watchdog.follow({ ...created, vmID: created.vmId }, { kind: 'silent' });
  ctx.advance(11_000);
  ctx.fake.queue('agentReady', 'fail', 'fail');
  ctx.watchdog.follow({ ...created, vmID: created.vmId }, { kind: 'silent' });

  await ctx.watchdog.settle();

  const imp = await ctx.client.imps.get({ name: 'dev' });

  expect(imp.state).toBe('running');
  expect(imp.agentSilentSince).toBeInstanceOf(Date);
  expect(ctx.fake.alive.has(getStubPid(ctx.fake, created))).toBeTrue();
});

test('it starts to count again for an imp whose turn is taken as the wait ends', async () => {
  updateEnv('IMP_WATCHDOG_ACTION', 'report');
  updateEnv('IMP_WATCHDOG_TIMEOUT_S', '10');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const created = await readImpByName(ctx.db, 'dev');

  invariant(created);

  ctx.watchdog.follow({ ...created, vmID: created.vmId }, { kind: 'silent' });
  ctx.advance(11_000);
  ctx.fake.queue('agentReady', 'fail', 'fail');

  await ctx.impd.imps.withImp({ id: created.id, by: 'impd' }, async () => {
    ctx.watchdog.follow({ ...created, vmID: created.vmId }, { kind: 'silent' });

    await ctx.watchdog.settle();
  });

  ctx.watchdog.follow({ ...created, vmID: created.vmId }, { kind: 'silent' });

  await ctx.watchdog.settle();

  const imp = await ctx.client.imps.get({ name: 'dev' });

  expect(imp).not.toHaveProperty('agentSilentSince');
});

test('it restarts a guest cold and records why, with an open use', async () => {
  updateEnv('IMP_WATCHDOG_ACTION', 'restart');
  updateEnv('IMP_WATCHDOG_TIMEOUT_S', '10');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const created = await readImpByName(ctx.db, 'dev');

  invariant(typeof created?.vmId === 'string');

  const use = ctx.impd.imps.tracker.reserve(created.id, 'exec', () => {});

  use.bind(created.vmId);
  ctx.watchdog.follow({ ...created, vmID: created.vmId }, { kind: 'silent' });
  ctx.advance(11_000);
  ctx.fake.queue('agentReady', 'fail', 'fail');

  const lines = captureImpdLogs();

  ctx.watchdog.follow({ ...created, vmID: created.vmId }, { kind: 'silent' });

  await ctx.watchdog.settle();

  const imp = await ctx.client.imps.get({ name: 'dev' });
  const boots = await listColdBoots(ctx.db, created.id);

  expect(ctx.fake.alive.has(getStubPid(ctx.fake, created))).toBeFalse();
  expect(ctx.fake.stops).toStrictEqual([{ pid: getStubPid(ctx.fake, created), graceful: false }]);
  expect(imp.state).toBe('running');
  expect(imp.coldBootReason).toBe('the watchdog restarted it: its agent stopped answering');
  expect(imp).not.toHaveProperty('agentSilentSince');
  expect(boots.map((boot) => boot.cause)).toStrictEqual(['watchdog', 'start']);
  expect(ctx.impd.imps.tracker.count(created.id)).toBe(0);
  expect(lines).toContain('INFO impd.imps imp=dev the watchdog booted it cold');
});

test('it warns while a kernel fault holds an imp back, and not after a reboot', async () => {
  const metrics = startInMemoryMetrics();

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const readReboot = async () => {
    const response = await ctx.impd.api.app.handle(new Request('http://impd.test/health'));
    const health: unknown = await response.json();
    const points = await metrics.readPoints('imp.host.reboot_needed');

    return { health, gauge: points.map((point) => point.value) };
  };

  writeFileSync(ctx.kernelFiles.taintPath, '128\n');

  const faulted = await readReboot();

  ctx.fake.alive.clear();

  await ctx.client.imps.get({ name: 'dev' });

  const refused = await toSettledResult(ctx.client.imps.start({ name: 'dev' }));
  const held = await readReboot();

  writeFileSync(ctx.kernelFiles.taintPath, '0\n');
  writeFileSync(ctx.kernelFiles.bootIdPath, 'd24f8b63-5e1a-4c09-87b2-3a6f1e0c9d58\n');

  await ctx.restartImpd();

  const rebooted = await readReboot();
  const started = await ctx.client.imps.start({ name: 'dev' });

  expect(refused).toMatchObject({
    status: 'rejected',
    reason: { code: 'PRECONDITION_FAILED', message: expect.toInclude('reboot the host') },
  });

  expect(started.state).toBe('running');

  expect([faulted, held, rebooted]).toStrictEqual([
    {
      health: { status: 'ok', ready: true, warnings: ['host needs a reboot: a kernel oops'] },
      gauge: [1],
    },
    {
      health: {
        status: 'ok',
        ready: true,
        warnings: [
          "The host's kernel failed under 1 imp, which can't start until it reboots. Put the other imps to sleep, and reboot the host.",
        ],
      },
      gauge: [1],
    },
    { health: { status: 'ok', ready: true, warnings: [] }, gauge: [0] },
  ]);
});

test('it keeps the awake deadline across the watchdog’s cold restart', async () => {
  updateEnv('IMP_WATCHDOG_ACTION', 'restart');
  updateEnv('IMP_WATCHDOG_TIMEOUT_S', '10');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'shore' });

  const heldShore = await ctx.client.imps.get({ name: 'shore' });

  await seedAwakeUntil(ctx.impd.tableCore, heldShore.id, ctx.now() + 600_000);

  const created = await readImpByName(ctx.db, 'shore');

  invariant(created);

  ctx.watchdog.follow({ ...created, vmID: created.vmId }, { kind: 'silent' });
  ctx.advance(11_000);
  ctx.fake.queue('agentReady', 'fail', 'fail');
  ctx.watchdog.follow({ ...created, vmID: created.vmId }, { kind: 'silent' });

  await ctx.watchdog.settle();

  const boots = await listColdBoots(ctx.db, created.id);
  const restarted = await ctx.client.imps.get({ name: created.id });

  expect({
    causes: boots.map((boot) => boot.cause),
    holdUntil: restarted.holdUntil,
  }).toStrictEqual({ causes: ['watchdog', 'start'], holdUntil: created.holdUntil ?? undefined });
});

test('it logs why a restart failed under restart when the cold boot fails', async () => {
  updateEnv('IMP_WATCHDOG_ACTION', 'restart');
  updateEnv('IMP_WATCHDOG_TIMEOUT_S', '10');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.impd.imps.createImp({ name: 'dev' });

  const created = await readImpByName(ctx.db, 'dev');

  invariant(typeof created?.vmId === 'string');

  ctx.watchdog.follow({ ...created, vmID: created.vmId }, { kind: 'silent' });
  ctx.advance(11_000);
  ctx.fake.queue('agentReady', 'fail', 'fail');
  ctx.fake.queue('boot', 'fail');

  const lines = captureImpdLogs();

  ctx.watchdog.follow({ ...created, vmID: created.vmId }, { kind: 'silent' });

  await ctx.watchdog.settle();

  expect(lines).toStrictEqual([
    'WARNING impd.imps imp=dev the agent has not answered for 11s; its VM still runs (watchdog: restart)',
    String.raw`INFO impd.imps imp=dev boot failed: no agent\nlog tail`,
    String.raw`WARNING impd.imps imp=dev the watchdog restart failed: boot failed: no agent\nlog tail`,
  ]);
});

test('it records a watchdog restart as the cause of a cold boot', async () => {
  updateEnv('IMP_WATCHDOG_ACTION', 'restart');
  updateEnv('IMP_WATCHDOG_TIMEOUT_S', '10');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.impd.imps.createImp({ name: 'dev' });

  const created = await readImpByName(ctx.db, 'dev');

  invariant(created);

  ctx.watchdog.follow({ ...created, vmID: created.vmId }, { kind: 'silent' });
  ctx.advance(11_000);
  ctx.fake.queue('agentReady', 'fail', 'fail');
  ctx.watchdog.follow({ ...created, vmID: created.vmId }, { kind: 'silent' });

  await ctx.watchdog.settle();

  const boots = await listColdBoots(ctx.db, created.id);

  expect(boots.map((boot) => boot.cause)).toStrictEqual(['watchdog', 'start']);
});

test('it keeps the memory for impd’s own user under snapshot, then boots the imp cold', async () => {
  updateEnv('IMP_WATCHDOG_ACTION', 'snapshot');
  updateEnv('IMP_WATCHDOG_TIMEOUT_S', '10');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.impd.imps.createImp({ name: 'dev' });

  const created = await readImpByName(ctx.db, 'dev');

  invariant(typeof created?.vmId === 'string');

  const lines = captureImpdLogs();
  const trace = buildOperationTrace(ctx.db);

  await ctx.followSilence('dev');

  const imp = await ctx.client.imps.get({ name: 'dev' });
  const boots = await listColdBoots(ctx.db, created.id);
  const kept = await ctx.readKept(created.id);

  const disk = kept.find((files) => files.kind === 'watchdog');
  const memory = kept.find((files) => files.kind === 'sleep');

  invariant(disk && memory);

  const paths = await Promise.all([
    ctx.storage.openPart(memory.id, 'mem'),
    ctx.storage.openPart(memory.id, 'vmstate'),
  ]);

  expect(trace.read().writes.slice(7, 9)).toStrictEqual([
    'files.capture succeeded',
    'imp.restart queued',
  ]);

  expect(kept).toHaveLength(2);
  expect(disk.createdAt).toStrictEqual(new Date(Date.UTC(2026, 0, 1) + 11_000));
  expect(paths.map((path) => statSync(path).mode & 0o777)).toStrictEqual([0o600, 0o600]);

  expect(lines).toContain(
    `INFO impd.imps imp=dev the watchdog kept its disk as ${disk.id} and its memory as ${memory.id}`,
  );

  expect(imp).toMatchObject({ state: 'running', keptMemory: disk.id });
  expect(ctx.fake.alive.has(getStubPid(ctx.fake, created))).toBeFalse();
  expect(boots.map((boot) => boot.cause)).toStrictEqual(['watchdog', 'start']);
});

test('it keeps one memory for each imp', async () => {
  updateEnv('IMP_WATCHDOG_ACTION', 'snapshot');
  updateEnv('IMP_WATCHDOG_TIMEOUT_S', '10');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.impd.imps.createImp({ name: 'dev' });
  await ctx.impd.imps.createImp({ name: 'pine' });

  const dev = await ctx.client.imps.get({ name: 'dev' });
  const pine = await ctx.client.imps.get({ name: 'pine' });

  await ctx.followSilence('dev');
  await ctx.followSilence('pine');

  const first = await ctx.readKept(dev.id);

  // past the wait between two restarts of one imp
  ctx.advance(60_000);

  await ctx.followSilence('dev');

  const second = await ctx.readKept(dev.id);
  const peer = await ctx.readKept(pine.id);

  await runArtifactRetention(ctx);

  const stored = await readArtifacts(ctx.db);

  const storedIDs = stored.map((artifact) => artifact.id);

  expect([first, second, peer].map((kept) => kept.length)).toStrictEqual([2, 2, 2]);
  expect(storedIDs).toIncludeAllMembers([...second, ...peer].map((files) => files.id));
  expect(storedIDs).not.toIncludeAnyMembers(first.map((files) => files.id));
});

test.each(['before-commit', 'after-commit'] as const)(
  'it keeps no memory for a removed imp when impd was killed %s of the removal',
  async (moment) => {
    updateEnv('IMP_WATCHDOG_ACTION', 'snapshot');
    updateEnv('IMP_WATCHDOG_TIMEOUT_S', '10');

    const killer = buildOperationKiller({
      moment,
      step: { kind: REMOVE_KIND, name: 'row', state: 'succeeded' },
      stopAt: 1,
    });

    const ctx = await setupTest({ wrapDatabase: killer.wrap });

    await ctx.createTestImage('ubuntu');
    await ctx.impd.imps.createImp({ name: 'dev' });

    const created = await ctx.client.imps.get({ name: 'dev' });

    await ctx.followSilence('dev');

    const before = await ctx.readKept(created.id);

    const removing = ctx.imps.destroyImp({ id: created.id, by: 'impd' });

    ignoreRejection(removing, 'the restarted impd finishes the removal');

    await killer.stopped;

    await ctx.restartImpd();

    await waitFor(async () => {
      const row = await readImpById(ctx.db, created.id);

      expect(row).toBeUndefined();
    });

    const after = await ctx.readKept(created.id);

    await runArtifactRetention(ctx);

    const stored = await readArtifacts(ctx.db);

    expect([before.length, after.length]).toStrictEqual([2, 0]);

    expect(stored.map((artifact) => artifact.id)).not.toIncludeAnyMembers(
      before.map((files) => files.id),
    );
  },
);

test.each([
  ...[1, 2, 3, 4, 5, 6, 7, 8].map((stop) => ({
    moment: 'before-commit' as const,
    stop,
    rolledBack: [stop],
    kept: (stop > 5 ? ['sleep', 'watchdog'] : []) satisfies ArtifactKind[],
  })),
  ...[1, 2, 3, 4, 5, 6, 7, 8].map((stop) => ({
    moment: 'after-commit' as const,
    stop,
    rolledBack: [],
    kept: (stop >= 5 ? ['sleep', 'watchdog'] : []) satisfies ArtifactKind[],
  })),
])(
  'it leaves the imp running and restarts it later when impd was killed at write $stop $moment of the watchdog snapshot',
  async (row) => {
    updateEnv('IMP_WATCHDOG_ACTION', 'snapshot');
    updateEnv('IMP_WATCHDOG_TIMEOUT_S', '10');

    const killer = buildOperationKiller({ stopAt: 'unarmed', moment: row.moment });

    const ctx = await setupTest({ wrapDatabase: killer.wrap });

    await ctx.createTestImage('ubuntu');
    await ctx.impd.imps.createImp({ name: 'dev' });

    const trace = buildOperationTrace(ctx.db);

    killer.arm(row.stop);

    const created = await ctx.client.imps.get({ name: 'dev' });

    ignoreRejection(ctx.followSilence('dev'), 'the impd that restarts the guest is killed');

    await killer.stopped;

    const writes = [
      'files.capture queued',
      'files.capture running, stage running',
      'stage replace undo',
      'stage replace undo',
      'stage succeeded',
      'commit running',
      'commit succeeded',
      'files.capture succeeded',
    ];

    expect(trace.read()).toStrictEqual({
      writes: writes.slice(0, row.stop),
      rolledBack: row.rolledBack,
    });

    await ctx.restartImpd();

    await waitFor(async () => {
      const open = await readOpenOperations(ctx.db);

      expect(open).toBeEmpty();
    });

    const between = await readImpByName(ctx.db, 'dev');
    const broken = await readBrokenInvariants(ctx, true);

    invariant(typeof between?.vmId === 'string');

    const guest = ctx.fake.readState(getStubPid(ctx.fake, between));

    // a kill after the save leaves its files, which the next save replaces
    const left = await ctx.readKept(created.id);

    await ctx.followSilence('dev');

    const imp = await ctx.client.imps.get({ name: 'dev' });
    const kept = await ctx.readKept(created.id);

    expect({
      between: between.state,
      guest,
      kept: left.map((files) => files.kind).toSorted(),
      broken,
    }).toStrictEqual({
      between: 'running',
      guest: 'Running',
      kept: row.kept,
      broken: [],
    });

    expect({ state: imp.state, kept: kept.length }).toStrictEqual({ state: 'running', kept: 2 });
    expect(kept.map((files) => files.id)).not.toIncludeAnyMembers(left.map((files) => files.id));
  },
);

test.each([
  { title: 'runs on', resumes: ['ok'] },
  { title: 'cannot resume', resumes: ['fail'] },
] as const)('it restarts a guest whose memory failed to save and that $title', async (row) => {
  updateEnv('IMP_WATCHDOG_ACTION', 'snapshot');
  updateEnv('IMP_WATCHDOG_TIMEOUT_S', '10');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.impd.imps.createImp({ name: 'dev' });

  const created = await readImpByName(ctx.db, 'dev');

  invariant(typeof created?.vmId === 'string');

  ctx.fake.queue('sleep', 'fail');
  ctx.fake.queue('guestResume', ...row.resumes);

  await ctx.followSilence('dev');

  const imp = await ctx.client.imps.get({ name: 'dev' });
  const kept = await ctx.readKept(created.id);
  const boots = await listColdBoots(ctx.db, created.id);

  expect(imp.state).toBe('running');
  expect(imp).not.toHaveProperty('keptMemory');
  expect(kept).toStrictEqual([]);
  expect(ctx.fake.alive.has(getStubPid(ctx.fake, created))).toBeFalse();
  expect(boots.map((boot) => boot.cause)).toStrictEqual(['watchdog', 'start']);
});

test('it boots the imp cold and keeps nothing under snapshot when the disk has no room', async () => {
  updateEnv('IMP_WATCHDOG_ACTION', 'snapshot');
  updateEnv('IMP_WATCHDOG_TIMEOUT_S', '10');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.impd.imps.createImp({ name: 'dev' });

  const created = await readImpByName(ctx.db, 'dev');

  invariant(typeof created?.vmId === 'string');

  ctx.diskUsage.availableBytes = 4 * 1024 ** 3;

  const lines = captureImpdLogs();

  await ctx.followSilence('dev');

  const imp = await readImpByName(ctx.db, 'dev');
  const kept = await ctx.readKept(created.id);

  expect(lines).toContain(
    'WARNING impd.imps imp=dev the watchdog failed to keep its memory: not enough free disk: 4.0 GiB free, 2.0 GiB wanted, and 5.0 GiB is held in reserve (IMP_DISK_RESERVE_GIB)',
  );

  expect(kept).toStrictEqual([]);
  expect(imp?.state).toBe('running');
  expect(ctx.fake.alive.has(getStubPid(ctx.fake, created))).toBeFalse();
});

test('it keeps the VM under restart when the agent answers again under the lock', async () => {
  updateEnv('IMP_WATCHDOG_ACTION', 'restart');
  updateEnv('IMP_WATCHDOG_TIMEOUT_S', '10');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.impd.imps.createImp({ name: 'dev' });

  const created = await readImpByName(ctx.db, 'dev');

  invariant(typeof created?.vmId === 'string');

  ctx.watchdog.follow({ ...created, vmID: created.vmId }, { kind: 'silent' });
  ctx.advance(11_000);
  ctx.fake.queue('agentReady', 'fail', 'ok');

  const lines = captureImpdLogs();

  ctx.watchdog.follow({ ...created, vmID: created.vmId }, { kind: 'silent' });

  await ctx.watchdog.settle();

  const boots = await listColdBoots(ctx.db, created.id);

  expect(ctx.fake.alive.has(getStubPid(ctx.fake, created))).toBeTrue();
  expect(boots.map((boot) => boot.cause)).toStrictEqual(['start']);

  expect(lines).toStrictEqual([
    'WARNING impd.imps imp=dev the agent has not answered for 11s; its VM still runs (watchdog: restart)',
    'INFO impd.imps imp=dev its agent answers again; the watchdog stands down',
  ]);
});

test('it leaves alone under restart a VM that a sleep and a wake replaced during the ping', async () => {
  updateEnv('IMP_WATCHDOG_ACTION', 'restart');
  updateEnv('IMP_WATCHDOG_TIMEOUT_S', '10');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.impd.imps.createImp({ name: 'dev' });

  const created = await readImpByName(ctx.db, 'dev');

  invariant(typeof created?.vmId === 'string');

  const seen = { ...created, vmId: 'v_replaced' };

  ctx.watchdog.follow({ ...seen, vmID: seen.vmId }, { kind: 'silent' });
  ctx.advance(11_000);
  ctx.fake.queue('agentReady', 'fail', 'fail');
  ctx.watchdog.follow({ ...seen, vmID: seen.vmId }, { kind: 'silent' });

  await ctx.watchdog.settle();

  const boots = await listColdBoots(ctx.db, created.id);

  expect(ctx.fake.alive.has(getStubPid(ctx.fake, created))).toBeTrue();
  expect(boots.map((boot) => boot.cause)).toStrictEqual(['start']);
});
