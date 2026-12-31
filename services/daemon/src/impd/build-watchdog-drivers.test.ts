import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { startInMemoryMetrics } from '@impz/shared/test-utils/start-in-memory-metrics';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { toSettledResult } from '@zgeoff/std';
import { updateEnv } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { listColdBoots } from '../platform/db/list-cold-boots';
import { readImpByName } from '../platform/db/list-imps';
import { getStubPid } from '../test-utils/imps/get-stub-pid';
import { captureImpdLogs } from '../test-utils/platform/capture-impd-logs';
import { seedAwakeUntil } from '../test-utils/platform/seed-awake-until';
import { readSnapshotMeta } from '../vm/sleep/snapshot-meta';
import { buildImpPaths, buildWatchdogSlot } from '../vm/storage/build-imp-paths';

async function setupTest() {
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
  });

  const watchdog = harness.impd.watchdog;

  invariant(watchdog);

  return Object.assign(harness, { watchdog, kernelFiles });
}

test('it marks since when the agent is silent and keeps the imp running under report', async () => {
  updateEnv('IMP_WATCHDOG_ACTION', 'report');
  updateEnv('IMP_WATCHDOG_TIMEOUT_S', '10');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const created = await readImpByName(ctx.db, 'dev');

  invariant(typeof created?.vmId === 'string');

  ctx.watchdog.follow(created, { kind: 'silent' });
  ctx.advance(11_000);
  ctx.fake.queue('agentReady', 'fail', 'fail');
  ctx.watchdog.follow(created, { kind: 'silent' });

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

  ctx.watchdog.follow(created, { kind: 'silent' });
  ctx.advance(11_000);
  ctx.fake.queue('agentReady', 'fail', 'fail');

  await ctx.impd.imps.withImp({ kind: 'resolved', imp: created }, async () => {
    ctx.watchdog.follow(created, { kind: 'silent' });

    await ctx.watchdog.settle();
  });

  ctx.watchdog.follow(created, { kind: 'silent' });

  await ctx.watchdog.settle();

  const imp = await ctx.client.imps.get({ name: 'dev' });

  expect(imp).not.toHaveProperty('agentSilentSince');
});

test('it restarts a guest cold and records why, with an open use and a lease', async () => {
  updateEnv('IMP_WATCHDOG_ACTION', 'restart');
  updateEnv('IMP_WATCHDOG_TIMEOUT_S', '10');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const created = await readImpByName(ctx.db, 'dev');

  invariant(typeof created?.vmId === 'string');

  await ctx.client.leases.acquire({ name: 'dev', label: 'build', ttlSeconds: 900 });

  const leases = await ctx.client.leases.list({ name: 'dev' });

  const use = ctx.impd.imps.tracker.reserve(created.id, 'exec', () => {});

  use.bind(created.vmId);
  ctx.watchdog.follow(created, { kind: 'silent' });
  ctx.advance(11_000);
  ctx.fake.queue('agentReady', 'fail', 'fail');

  const lines = captureImpdLogs();

  ctx.watchdog.follow(created, { kind: 'silent' });

  await ctx.watchdog.settle();

  const imp = await ctx.client.imps.get({ name: 'dev' });
  const boots = await listColdBoots(ctx.db, created.id);
  const kept = await ctx.client.leases.list({ name: 'dev' });

  expect(ctx.fake.alive.has(getStubPid(ctx.fake, created))).toBeFalse();
  expect(ctx.fake.stops).toStrictEqual([{ pid: getStubPid(ctx.fake, created), graceful: false }]);
  expect(imp.state).toBe('running');
  expect(imp.coldBootReason).toBe('the watchdog restarted it: its agent stopped answering');
  expect(imp).not.toHaveProperty('agentSilentSince');
  expect(boots.map((boot) => boot.cause)).toStrictEqual(['watchdog', 'start']);
  expect(kept).toStrictEqual(leases);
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

  ctx.watchdog.follow(created, { kind: 'silent' });
  ctx.advance(11_000);
  ctx.fake.queue('agentReady', 'fail', 'fail');
  ctx.watchdog.follow(created, { kind: 'silent' });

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

  ctx.watchdog.follow(created, { kind: 'silent' });
  ctx.advance(11_000);
  ctx.fake.queue('agentReady', 'fail', 'fail');
  ctx.fake.queue('boot', 'fail');

  const lines = captureImpdLogs();

  ctx.watchdog.follow(created, { kind: 'silent' });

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

  ctx.watchdog.follow(created, { kind: 'silent' });
  ctx.advance(11_000);
  ctx.fake.queue('agentReady', 'fail', 'fail');
  ctx.watchdog.follow(created, { kind: 'silent' });

  await ctx.watchdog.settle();

  const boots = await listColdBoots(ctx.db, created.id);

  expect(boots.map((boot) => boot.cause)).toStrictEqual(['watchdog', 'start']);
});

test('it writes the memory to the owner-only watchdog slot under snapshot, then boots cold', async () => {
  updateEnv('IMP_WATCHDOG_ACTION', 'snapshot');
  updateEnv('IMP_WATCHDOG_TIMEOUT_S', '10');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.impd.imps.createImp({ name: 'dev' });

  const created = await readImpByName(ctx.db, 'dev');

  invariant(typeof created?.vmId === 'string');

  ctx.watchdog.follow(created, { kind: 'silent' });
  ctx.advance(11_000);
  ctx.fake.queue('agentReady', 'fail', 'fail');

  const lines = captureImpdLogs();

  ctx.watchdog.follow(created, { kind: 'silent' });

  await ctx.watchdog.settle();

  const slot = buildWatchdogSlot(buildImpPaths(ctx.dataDir, created.id).directory);

  const imp = await readImpByName(ctx.db, 'dev');
  const boots = await listColdBoots(ctx.db, created.id);

  expect(lines).toContain(
    `INFO impd.imps imp=dev the watchdog kept its memory in ${slot.snapshotDir}`,
  );

  expect(statSync(slot.snapshotDir).mode & 0o777).toBe(0o700);
  expect(statSync(slot.memFile).mode & 0o777).toBe(0o600);
  expect(statSync(slot.snapshotMeta).mode & 0o777).toBe(0o600);
  expect(imp?.state).toBe('running');
  expect(ctx.fake.alive.has(getStubPid(ctx.fake, created))).toBeFalse();
  expect(boots.map((boot) => boot.cause)).toStrictEqual(['watchdog', 'start']);
});

test('it stamps the watchdog snapshot with the time on impd’s clock', async () => {
  updateEnv('IMP_WATCHDOG_ACTION', 'snapshot');
  updateEnv('IMP_WATCHDOG_TIMEOUT_S', '10');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.impd.imps.createImp({ name: 'dev' });

  const created = await readImpByName(ctx.db, 'dev');

  invariant(typeof created?.vmId === 'string');

  ctx.watchdog.follow(created, { kind: 'silent' });
  ctx.advance(11_000);
  ctx.fake.queue('agentReady', 'fail', 'fail');
  ctx.watchdog.follow(created, { kind: 'silent' });

  await ctx.watchdog.settle();

  const slot = buildWatchdogSlot(buildImpPaths(ctx.dataDir, created.id).directory);

  expect(readSnapshotMeta(slot).createdAt).toBe(Date.UTC(2026, 0, 1) + 11_000);
});

test('it removes the watchdog slot with a destroyed imp', async () => {
  updateEnv('IMP_WATCHDOG_ACTION', 'snapshot');
  updateEnv('IMP_WATCHDOG_TIMEOUT_S', '10');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.impd.imps.createImp({ name: 'dev' });

  const created = await readImpByName(ctx.db, 'dev');

  invariant(created);

  ctx.watchdog.follow(created, { kind: 'silent' });
  ctx.advance(11_000);
  ctx.fake.queue('agentReady', 'fail', 'fail');
  ctx.watchdog.follow(created, { kind: 'silent' });

  await ctx.watchdog.settle();
  await ctx.impd.imps.destroyImp({ kind: 'name', name: 'dev' });

  const slot = buildWatchdogSlot(buildImpPaths(ctx.dataDir, created.id).directory);

  expect(existsSync(slot.snapshotDir)).toBeFalse();
});

test('it boots the imp cold with no slot under snapshot when the disk has no room', async () => {
  updateEnv('IMP_WATCHDOG_ACTION', 'snapshot');
  updateEnv('IMP_WATCHDOG_TIMEOUT_S', '10');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.impd.imps.createImp({ name: 'dev' });

  const created = await readImpByName(ctx.db, 'dev');

  invariant(typeof created?.vmId === 'string');

  ctx.diskUsage.availableBytes = 4 * 1024 ** 3;

  ctx.watchdog.follow(created, { kind: 'silent' });
  ctx.advance(11_000);
  ctx.fake.queue('agentReady', 'fail', 'fail');

  const lines = captureImpdLogs();

  ctx.watchdog.follow(created, { kind: 'silent' });

  await ctx.watchdog.settle();

  const imp = await readImpByName(ctx.db, 'dev');

  const slot = buildWatchdogSlot(buildImpPaths(ctx.dataDir, created.id).directory);

  expect(lines).toContain(
    'WARNING impd.imps imp=dev no watchdog snapshot: not enough free disk: 4.0 GiB free, 2.0 GiB wanted, and 5.0 GiB is held in reserve (IMP_DISK_RESERVE_GIB)',
  );

  expect(existsSync(slot.snapshotDir)).toBeFalse();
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

  ctx.watchdog.follow(created, { kind: 'silent' });
  ctx.advance(11_000);
  ctx.fake.queue('agentReady', 'fail', 'ok');

  const lines = captureImpdLogs();

  ctx.watchdog.follow(created, { kind: 'silent' });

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

  ctx.watchdog.follow(seen, { kind: 'silent' });
  ctx.advance(11_000);
  ctx.fake.queue('agentReady', 'fail', 'fail');
  ctx.watchdog.follow(seen, { kind: 'silent' });

  await ctx.watchdog.settle();

  const boots = await listColdBoots(ctx.db, created.id);

  expect(ctx.fake.alive.has(getStubPid(ctx.fake, created))).toBeTrue();
  expect(boots.map((boot) => boot.cause)).toStrictEqual(['start']);
});
