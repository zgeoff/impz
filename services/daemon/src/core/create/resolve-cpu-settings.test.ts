import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { getStubPid } from '../../test-utils/core/get-stub-pid';
import { withNamedImp } from '../../test-utils/core/with-named-imp';
import { buildStatementLog } from '../../test-utils/platform/build-statement-log';
import { buildStubCpuCgroups } from '../../test-utils/vm/build-stub-cpu-cgroups';
import { readSleepMeta } from '../../test-utils/vm/read-sleep-meta';
import { createCpuCgroups } from '../../vm/backends/firecracker/cpu-cgroups';
import { buildImpPaths } from '../../vm/storage/build-imp-paths';
import { NoJailCgroupError } from '../drivers/vm/no-jail-cgroup-error';
import { readImpByName, updateImpActivity } from '../rows/list-imps';

function setupTest(
  options: Pick<TestImpdOptions, 'env' | 'cgroups' | 'hostCpus' | 'frozenClockMs'> = {},
) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return startTestImpd(stack, options);
}

test('it boots a new imp with the limit and weight it was given', async () => {
  const stub = buildStubCpuCgroups();

  const ctx = await setupTest({ cgroups: stub.cgroups });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev', cpuLimit: 1.5, cpuWeight: 200 });

  expect(created.cpu).toStrictEqual({ limit: 1.5, weight: 200 });
  expect(stub.calls).toStrictEqual([`memory ${created.id} 2048`, `setup ${created.id} 1.5/200`]);
});

test('it boots a fork with the limit and weight of its source', async () => {
  const stub = buildStubCpuCgroups();

  const ctx = await setupTest({ cgroups: stub.cgroups });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', cpuLimit: 1.5, cpuWeight: 200 });

  const forked = await ctx.client.imps.fork({ source: 'dev', name: 'copy' });

  expect(forked.cpu).toStrictEqual({ limit: 1.5, weight: 200 });
  expect(stub.readGroup(forked.id)?.cpu).toStrictEqual({ limit: 1.5, weight: 200 });
});

test('it applies a new limit to a running imp at once', async () => {
  const stub = buildStubCpuCgroups();

  const ctx = await setupTest({ cgroups: stub.cgroups });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });
  const running = await ctx.client.imps.update({ name: 'dev', cpuLimit: 0.5 });

  expect(running.cpu).toStrictEqual({ limit: 0.5, weight: 100 });

  expect(stub.calls).toStrictEqual([
    `memory ${created.id} 2048`,
    `setup ${created.id} null/100`,
    `apply ${created.id} 0.5/100`,
  ]);
});

test('it applies new settings to a sleeping imp at its wake', async () => {
  const stub = buildStubCpuCgroups();

  const ctx = await setupTest({ cgroups: stub.cgroups });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev', cpuLimit: 0.5 });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.update({ name: 'dev', cpuLimit: null, cpuWeight: 300 });
  await ctx.client.imps.wake({ name: 'dev' });

  expect(stub.calls).toStrictEqual([
    `memory ${created.id} 2048`,
    `setup ${created.id} 0.5/100`,
    `setup ${created.id} 0.5/100`,
    `lift ${created.id}`,
    `lift memory ${created.id}`,
    `setup ${created.id} null/300`,
    `memory ${created.id} 2048`,
    `lift ${created.id}`,
    `limit ${created.id}`,
  ]);
});

test('it removes the cgroup of an imp that stops', async () => {
  const stub = buildStubCpuCgroups();

  const ctx = await setupTest({ cgroups: stub.cgroups });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.stop({ name: 'dev' });

  expect(stub.calls.at(-1)).toBe(`remove ${created.id}`);
});

test('it sets the HTTP port and leaves the CPU settings as they were', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', cpuLimit: 1.5 });

  const updated = await ctx.client.imps.update({ name: 'dev', httpPort: 3000 });
  const read = await ctx.client.imps.get({ name: 'dev' });

  expect(updated.httpPort).toBe(3000);
  expect(read.httpPort).toBe(3000);
  expect(read.cpu).toStrictEqual({ limit: 1.5, weight: 100 });
});

test('it refuses a vCPU count change on a running imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await expect(ctx.client.imps.update({ name: 'dev', vcpus: 4 })).rejects.toMatchObject({
    code: 'INVALID_STATE',
  });
});

test('it changes the vCPU count of a stopped imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.stop({ name: 'dev' });

  const stopped = await ctx.client.imps.update({ name: 'dev', vcpus: 4 });

  expect(stopped.vcpus).toBe(4);
});

test('it refuses a limit above the host cores', async () => {
  const ctx = await setupTest({ hostCpus: 4 });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await expect(ctx.client.imps.update({ name: 'dev', cpuLimit: 5 })).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });
});

test('it refuses a limit below a tenth of a core', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await expect(ctx.client.imps.update({ name: 'dev', cpuLimit: 0.05 })).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });
});

test('it refuses a weight of zero', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await expect(ctx.client.imps.update({ name: 'dev', cpuWeight: 0 })).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });
});

test('it counts a wake and opens an awake span', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });

  const awake = await readImpByName(ctx.db, 'dev');

  expect(awake?.wakeCount).toBe(1);
  expect(awake?.awakeSince).toBeValidDate();
});

test('it ends the awake span of a VM found dead at its last activity', async () => {
  const stub = buildStubCpuCgroups();

  const ctx = await setupTest({ cgroups: stub.cgroups });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });

  const awake = await readImpByName(ctx.db, 'dev');

  invariant(awake?.awakeSince);
  invariant(awake.vmId !== null);

  await updateImpActivity(ctx.db, created.id, new Date(awake.awakeSince.getTime() + 2000));

  ctx.fake.alive.delete(getStubPid(ctx.fake, awake));

  const api = await ctx.client.imps.get({ name: 'dev' });
  const repaired = await readImpByName(ctx.db, 'dev');

  expect(api.state).toBe('stopped');
  expect(stub.calls.at(-1)).toBe(`remove ${created.id}`);
  expect(repaired?.awakeSince).toBeNull();
  expect(repaired?.awakeMs).toBe(awake.awakeMs + 2000);
  expect(api.resources).toMatchObject({ wakeCount: 1, awakeMs: awake.awakeMs + 2000 });
});

test('it counts a cold boot for a wake as a wake', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  ctx.fake.queue('wake', 'fail');

  const cold = await ctx.client.imps.wake({ name: 'dev' });

  expect(cold.state).toBe('running');
  expect(cold.resources?.wakeCount).toBe(1);
});

test('it shows RAM but no sample until the first pass over the VMs', async () => {
  const stub = buildStubCpuCgroups();

  const ctx = await setupTest({ cgroups: stub.cgroups });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const started = await ctx.client.imps.get({ name: 'dev' });

  invariant(started.resources);

  expect(started.ramMib).toBe(300);
  expect(started.resources.sample).toBeUndefined();
});

test('it shows no CPU share after the first pass over the VMs', async () => {
  const stub = buildStubCpuCgroups();

  const ctx = await setupTest({
    cgroups: stub.cgroups,
    frozenClockMs: Date.parse('2026-10-02T12:00:00Z'),
  });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.tickers.fire('telemetry.resources');

  const first = await ctx.client.imps.get({ name: 'dev' });

  expect(first.resources?.sample).toStrictEqual({
    measuredAt: new Date('2026-10-02T12:00:00Z'),
    cpuThrottledMs: 0,
    netRxBytes: 0,
    netTxBytes: 0,
  });
});

test('it shows the CPU share and the throttled time after a second pass over the VMs', async () => {
  const stub = buildStubCpuCgroups();

  const ctx = await setupTest({
    cgroups: stub.cgroups,
    frozenClockMs: Date.parse('2026-10-02T12:00:00Z'),
  });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.tickers.fire('telemetry.resources');

  ctx.advance(5000);
  stub.cpuStats.set(created.id, { usageUsec: 2_500_000, throttledUsec: 2_000_000 });

  await ctx.tickers.fire('telemetry.resources');

  const second = await ctx.client.imps.get({ name: 'dev' });

  expect(second.resources?.sample?.cpuPercent).toBe(50);
  expect(second.resources?.sample?.cpuThrottledMs).toBe(2000);
});

test('it refuses to start a jailed VM without its cgroup, and says why', async () => {
  const ctx = await setupTest({ env: { IMP_JAILER: 'true' } });

  await ctx.createTestImage('ubuntu');

  await expect(ctx.imps.createImp({ name: 'dev' })).rejects.toStrictEqual(new NoJailCgroupError());

  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp?.state).toBe('error');
  expect(imp?.error).toContain('set IMP_JAILER=false');
  expect(ctx.fake.boots).toBeEmpty();
});

test('it leaves a jailed imp asleep, with its memory, when its cgroup cannot be made at the wake', async () => {
  const cgroupRoot = mkdtempSync(join(tmpdir(), 'imp-cgroups-'));

  onTestFinished(() => {
    rmSync(cgroupRoot, { recursive: true, force: true });
  });

  mkdirSync(join(cgroupRoot, 'imps'));
  writeFileSync(join(cgroupRoot, 'imps', 'cgroup.subtree_control'), 'cpu');

  const ctx = await setupTest({
    cgroups: createCpuCgroups({ root: cgroupRoot }),
    env: { IMP_JAILER: 'true' },
  });

  await ctx.createTestImage('ubuntu');

  const created = await ctx.imps.createImp({ name: 'dev' });
  const running = await readImpByName(ctx.db, 'dev');

  const groupDir = join(cgroupRoot, 'imps', created.id);

  invariant(running);
  writeFileSync(join(groupDir, 'cgroup.procs'), String(getStubPid(ctx.fake, running)));

  await withNamedImp(ctx.db, 'dev', ctx.imps.sleepImp);

  rmSync(groupDir, { recursive: true, force: true });
  mkdirSync(join(groupDir, 'cpu.weight'), { recursive: true });
  writeFileSync(join(groupDir, 'cgroup.procs'), '');

  await expect(withNamedImp(ctx.db, 'dev', ctx.imps.wakeImp)).rejects.toStrictEqual(
    new NoJailCgroupError(),
  );

  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp?.state).toBe('sleeping');

  expect(
    (await readSleepMeta(ctx.db, buildImpPaths(ctx.dataDir, created.id).impId)) !== null,
  ).toBeTrue();

  expect(ctx.fake.wakes).toBeEmpty();
});

test('it leaves the other imps running when a wake is refused for its cgroup', async () => {
  const cgroupRoot = mkdtempSync(join(tmpdir(), 'imp-cgroups-'));

  onTestFinished(() => {
    rmSync(cgroupRoot, { recursive: true, force: true });
  });

  mkdirSync(join(cgroupRoot, 'imps'));
  writeFileSync(join(cgroupRoot, 'imps', 'cgroup.subtree_control'), 'cpu');

  const ctx = await setupTest({
    cgroups: createCpuCgroups({ root: cgroupRoot }),
    env: {
      IMP_JAILER: 'true',
      IMP_RAM_BUDGET_MIB: '1000',
      IMP_DEFAULT_MEMORY_MIB: '256',
      IMP_BOOT_RESERVE_PERCENT: '100',
      IMP_WAKE_RESERVE_MIB: '900',
    },
  });

  await ctx.createTestImage('ubuntu');

  const created = await ctx.imps.createImp({ name: 'dev' });
  const running = await readImpByName(ctx.db, 'dev');

  const groupDir = join(cgroupRoot, 'imps', created.id);

  invariant(running);
  writeFileSync(join(groupDir, 'cgroup.procs'), String(getStubPid(ctx.fake, running)));

  await withNamedImp(ctx.db, 'dev', ctx.imps.sleepImp);

  await ctx.imps.createImp({ name: 'other', memoryMib: 720 });

  rmSync(groupDir, { recursive: true, force: true });
  mkdirSync(join(groupDir, 'cpu.weight'), { recursive: true });
  writeFileSync(join(groupDir, 'cgroup.procs'), '');

  ctx.advance(30_000);

  const [refused] = await Promise.allSettled([withNamedImp(ctx.db, 'dev', ctx.imps.wakeImp)]);
  const other = await readImpByName(ctx.db, 'other');

  expect({ refused: refused.status, other: other?.state }).toStrictEqual({
    refused: 'rejected',
    other: 'running',
  });
});

test('it wakes a jailed imp once its cgroup can be made again', async () => {
  const cgroupRoot = mkdtempSync(join(tmpdir(), 'imp-cgroups-'));

  onTestFinished(() => {
    rmSync(cgroupRoot, { recursive: true, force: true });
  });

  mkdirSync(join(cgroupRoot, 'imps'));
  writeFileSync(join(cgroupRoot, 'imps', 'cgroup.subtree_control'), 'cpu');

  const ctx = await setupTest({
    cgroups: createCpuCgroups({ root: cgroupRoot }),
    env: { IMP_JAILER: 'true' },
  });

  await ctx.createTestImage('ubuntu');

  const created = await ctx.imps.createImp({ name: 'dev' });
  const running = await readImpByName(ctx.db, 'dev');

  const groupDir = join(cgroupRoot, 'imps', created.id);

  invariant(running);
  writeFileSync(join(groupDir, 'cgroup.procs'), String(getStubPid(ctx.fake, running)));

  await withNamedImp(ctx.db, 'dev', ctx.imps.sleepImp);

  rmSync(groupDir, { recursive: true, force: true });
  mkdirSync(join(groupDir, 'cpu.weight'), { recursive: true });
  writeFileSync(join(groupDir, 'cgroup.procs'), '');

  const [refused] = await Promise.allSettled([withNamedImp(ctx.db, 'dev', ctx.imps.wakeImp)]);

  rmSync(groupDir, { recursive: true });

  const woken = await withNamedImp(ctx.db, 'dev', ctx.imps.wakeImp);

  expect(refused).toStrictEqual({
    status: 'rejected',
    reason: new NoJailCgroupError(),
  });

  expect(woken.state).toBe('running');
  expect(ctx.fake.wakes).toHaveLength(1);
});

test('it reports when a running CPU update has no controller and saves the settings together', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups({ isEnforced: false }).cgroups });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'linden' });

  const updated = await ctx.client.imps.update({
    name: 'linden',
    cpuLimit: 0.5,
    labels: { stage: 'test' },
  });

  const after = await readImpByName(ctx.db, 'linden');

  expect([updated.warning, after?.cpu, after?.labels]).toStrictEqual([
    expect.stringContaining('next start'),
    { limit: 0.5, weight: 100 },
    { stage: 'test' },
  ]);
});

test('it commits the settings once before applying CPU limits and applies them on the next start after a failure', async () => {
  const stub = buildStubCpuCgroups();
  const beforeApply: string[][] = [];

  const ctx = await setupTest({
    cgroups: {
      ...stub.cgroups,
      writeLimits: () => {
        beforeApply.push(log.readWriteTransaction('imps'));
        throw new Error('quota write rejected');
      },
    },
  });

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'spruce' });

  const log = buildStatementLog(ctx.db);

  const updated = await ctx.client.imps.update({
    name: 'spruce',
    cpuWeight: 333,
    labels: { stage: 'test' },
  });

  const after = await readImpByName(ctx.db, 'spruce');

  const runningCpu = stub.readGroup(imp.id)?.cpu;

  const writes = log.statements.filter((statement) =>
    /^update "imps".*"cpu_weight"/iu.test(statement),
  );

  await ctx.client.imps.stop({ name: 'spruce' });
  await ctx.client.imps.start({ name: 'spruce' });

  expect([
    updated.warning,
    after?.cpu,
    after?.labels,
    beforeApply.map((statements) => statements.at(-1)?.toLowerCase()),
    writes.length,
    runningCpu,
    stub.readGroup(imp.id)?.cpu,
  ]).toStrictEqual([
    expect.stringContaining('could not be applied to the running VM'),
    { limit: null, weight: 333 },
    { stage: 'test' },
    ['commit'],
    1,
    imp.cpu,
    { limit: null, weight: 333 },
  ]);
});
