import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { updateEnv } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { readImpById } from '../../../platform/db/list-imps';
import { getStubPid } from '../../../test-utils/imps/get-stub-pid';
import { captureImpdLogs } from '../../../test-utils/platform/capture-impd-logs';
import { buildStubCpuCgroups } from '../../../test-utils/vm/build-stub-cpu-cgroups';
import { readSleepMeta } from '../../../test-utils/vm/read-sleep-meta';
import { buildImpPaths } from '../../storage/build-imp-paths';
import { buildMemoryMax, createCpuCgroups } from './cpu-cgroups';
import {
  getLowMib,
  getRegionMib,
  getSpareTotalMib,
  getStructPageMib,
  resolveMaxMemoryMib,
  toWholeBlocks,
} from './resolve-max-memory-mib';

async function setupTest(options: Pick<TestImpdOptions, 'cgroups'> = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const cgroups = buildStubCpuCgroups();

  const harness = await startTestImpd(stack, {
    env: readImpEnv(),
    cgroups: options.cgroups ?? cgroups.cgroups,
  });

  // Object.assign keeps the harness's getters live, where a spread reads each of them once.
  return Object.assign(harness, { cgroups });
}

test.each([
  ['an imp that does not grow', 512, 512, 0],
  ['growth of exactly one slot', 512, 640, 128],
  ['growth past a slot, rounded up to whole slots', 512, 700, 256],
])('#findRegionMib gives %s its region', (_label, memoryMib, maxMemoryMib, regionMib) => {
  expect(getRegionMib(memoryMib, maxMemoryMib)).toBe(regionMib);
});

test.each([
  ['128 MiB for a small guest', 512, 128],
  ['15 % of a large guest', 2000, 300],
])('#findLowMib sets the grow mark at %s', (_label, totalMib, lowMib) => {
  expect(getLowMib(totalMib)).toBe(lowMib);
});

test('#findSpareTotalMib leaves a small guest a step more than 128 MiB free', () => {
  expect(getSpareTotalMib(200)).toBe(584);
});

test('#findSpareTotalMib leaves a large guest a step more than 15 % of it free', () => {
  expect(getSpareTotalMib(2000)).toBe(2655);
});

test('#findStructPageMib costs 16 MiB of struct pages per GiB plugged, rounded up', () => {
  expect(getStructPageMib(3072)).toBe(48);
});

test('#toWholeBlocks rounds up to whole 2 MiB blocks', () => {
  expect(toWholeBlocks(1033)).toBe(1034);
});

test('#resolveMaxMemoryMib gives an imp that asks for no max its memory', () => {
  expect(resolveMaxMemoryMib(512, undefined)).toBe(512);
});

test('#resolveMaxMemoryMib takes a max up to 4 times the memory', () => {
  expect(resolveMaxMemoryMib(512, 2048)).toBe(2048);
});

test('#resolveMaxMemoryMib refuses a max below the memory as a bad request', async () => {
  await expect(Promise.try(() => resolveMaxMemoryMib(512, 256))).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: 'the max memory (256 MiB) is less than the memory (512 MiB)',
  });
});

test('#resolveMaxMemoryMib refuses a max past 4 times the memory as a bad request', async () => {
  await expect(Promise.try(() => resolveMaxMemoryMib(512, 2050))).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });
});

test.each([
  { memoryMib: 257, requested: 514 },
  { memoryMib: 256, requested: 513 },
])(
  '#resolveMaxMemoryMib refuses a growing imp of $memoryMib MiB and a max of $requested MiB',
  (row) => {
    expect(() => resolveMaxMemoryMib(row.memoryMib, row.requested)).toThrow(
      `an imp that grows needs a memory (${String(row.memoryMib)} MiB) and a max memory (${String(row.requested)} MiB) of whole 2 MiB blocks`,
    );
  },
);

test('#resolveMaxMemoryMib takes an odd memory for an imp that does not grow', () => {
  expect(resolveMaxMemoryMib(257, 257)).toBe(257);
});

test('#resolveMaxMemoryMib says to raise the memory with a max past 4 times it', () => {
  expect(() => resolveMaxMemoryMib(512, 2050)).toThrow(
    'the max memory (2050 MiB) is more than 4 × the memory (2048 MiB)',
  );
});

test('it refuses a max above 4 × the memory at create', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const creating = createReadyImp(ctx.client, { name: 'big', memoryMib: 256, maxMemoryMib: 1025 });

  await expect(creating).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  await expect(creating).rejects.toThrow('more than 4 × the memory (1024 MiB)');
});

test('it refuses a max below the memory at create', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await expect(
    createReadyImp(ctx.client, { name: 'small', memoryMib: 512, maxMemoryMib: 256 }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});

test('it creates an imp with a max of 4 × its memory', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, {
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 1024,
  });

  expect(created).toMatchObject({ memoryMib: 256, maxMemoryMib: 1024 });
});

test('it creates an imp with no max when the create asks for none', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'plain', memoryMib: 256 });

  expect(created).not.toHaveProperty('maxMemoryMib');
});

test('it forks an imp with the max of its source', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256, maxMemoryMib: 1024 });

  const fork = await ctx.client.imps.fork({ source: 'dev', name: 'twin' });

  expect(fork).toMatchObject({ memoryMib: 256, maxMemoryMib: 1024 });
});

test('it never boots an imp whose max is larger than the whole RAM budget', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '1024');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const creating = ctx.impd.imps.createImp({ name: 'big', memoryMib: 512, maxMemoryMib: 2048 });

  await expect(creating).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });
  await expect(creating).rejects.toThrow('at its max (2048 MiB)');
});

test('it unplugs on a sleep what the guest can spare', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, {
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 1024,
  });

  const paths = buildImpPaths(ctx.dataDir, created.id);

  ctx.fake.guestMemory.set(paths.directory, {
    baseMib: 256,
    pluggedMib: 512,
    requestedMib: 512,
    usedMib: 100,
    unplugFloorMib: 256,
  });

  await ctx.client.imps.sleep({ name: 'dev' });

  const sleptMeta = await readSleepMeta(ctx.db, paths.impId);

  expect(sleptMeta).toMatchObject({ memoryMib: 256, pluggedMib: 256 });
  expect(ctx.fake.guestMemory.get(paths.directory)?.requestedMib).toBe(256);
  expect(ctx.logs).toSatisfyAny((line: string) => line.includes('256 MiB plugged'));
});

test('it allows on a wake what the guest kept plugged at its sleep', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, {
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 1024,
  });

  const paths = buildImpPaths(ctx.dataDir, created.id);

  ctx.fake.guestMemory.set(paths.directory, {
    baseMib: 256,
    pluggedMib: 512,
    requestedMib: 512,
    usedMib: 100,
    unplugFloorMib: 256,
  });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });

  expect(
    ctx.cgroups.calls.filter((call) => call.startsWith(`memory ${created.id} `)),
  ).toStrictEqual([`memory ${created.id} 256`, `memory ${created.id} 512`]);
});

test('it records what a plug under way asked for at a sleep', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, {
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 1024,
  });

  const paths = buildImpPaths(ctx.dataDir, created.id);

  ctx.fake.guestMemory.set(paths.directory, {
    baseMib: 256,
    pluggedMib: 256,
    requestedMib: 512,
    usedMib: 400,
    unplugFloorMib: 0,
  });

  await ctx.client.imps.sleep({ name: 'dev' });

  const sleptMeta = await readSleepMeta(ctx.db, paths.impId);

  expect(sleptMeta).toMatchObject({ pluggedMib: 512 });
});

test('it sleeps with the plugged memory, and logs why, when the shrink before the sleep fails', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, {
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 1024,
  });

  const paths = buildImpPaths(ctx.dataDir, created.id);

  ctx.fake.guestMemory.set(paths.directory, {
    baseMib: 256,
    pluggedMib: 512,
    requestedMib: 512,
    usedMib: 100,
    unplugFloorMib: 0,
  });

  ctx.fake.queue('plug', 'fail');

  const lines = captureImpdLogs();

  const asleep = await ctx.client.imps.sleep({ name: 'dev' });

  expect(asleep.state).toBe('sleeping');

  const sleptMeta = await readSleepMeta(ctx.db, paths.impId);

  expect(sleptMeta).toMatchObject({ pluggedMib: 512 });
  expect(lines).toContain('WARNING impd.imps imp=dev no shrink before the sleep: plug failed');
});

test('it allows on a wake what a plug under way at the sleep asked for', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, {
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 1024,
  });

  const paths = buildImpPaths(ctx.dataDir, created.id);

  ctx.fake.guestMemory.set(paths.directory, {
    baseMib: 256,
    pluggedMib: 256,
    requestedMib: 512,
    usedMib: 400,
    unplugFloorMib: 0,
  });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });

  expect(ctx.cgroups.calls.findLast((call) => call.startsWith(`memory ${created.id} `))).toBe(
    `memory ${created.id} 768`,
  );
});

test('it sleeps an imp that does not grow without asking its guest', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'plain', memoryMib: 256 });

  const paths = buildImpPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'plain' });

  const meta = await readSleepMeta(ctx.db, paths.impId);

  invariant(meta);

  expect(ctx.fake.guestMemory.has(paths.directory)).toBeFalse();
  expect(meta).not.toHaveProperty('pluggedMib');
});

test('it raises memory.max with a grow of the guest', async () => {
  const root = await mkdtemp(join(tmpdir(), 'imp-elastic-cgroups-'));

  await mkdir(join(root, 'imps'));
  await writeFile(join(root, 'imps', 'cgroup.subtree_control'), 'cpu memory\n');

  const ctx = await setupTest({ cgroups: createCpuCgroups({ root }) });

  await ctx.createTestImage('ubuntu');

  onTestFinished(() => rm(root, { recursive: true, force: true }));

  ctx.fake.agent.version = '0.17.0';

  const created = await ctx.impd.imps.createImp({
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 1024,
  });

  const paths = buildImpPaths(ctx.dataDir, created.id);

  ctx.fake.guestMemory.set(paths.directory, {
    baseMib: 256,
    pluggedMib: 0,
    requestedMib: 0,
    usedMib: 200,
    unplugFloorMib: 0,
  });

  await ctx.impd.governed.memory.runTick();

  expect(ctx.fake.guestMemory.get(paths.directory)?.pluggedMib).toBe(256);

  const memoryMax = await readFile(join(root, 'imps', created.id, 'memory.max'), 'utf8');

  expect(memoryMax).toBe(buildMemoryMax(512));
});

test('it sets memory.max to the memory at the first boot', async () => {
  const root = await mkdtemp(join(tmpdir(), 'imp-elastic-cgroups-'));

  await mkdir(join(root, 'imps'));
  await writeFile(join(root, 'imps', 'cgroup.subtree_control'), 'cpu memory\n');

  const ctx = await setupTest({ cgroups: createCpuCgroups({ root }) });

  await ctx.createTestImage('ubuntu');

  onTestFinished(() => rm(root, { recursive: true, force: true }));

  const created = await ctx.impd.imps.createImp({
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 1024,
  });

  const memoryMax = await readFile(join(root, 'imps', created.id, 'memory.max'), 'utf8');

  expect(memoryMax).toBe(buildMemoryMax(256));
});

test('it consumes the snapshot meta of an elastic imp on a wake', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, {
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 1024,
  });

  const paths = buildImpPaths(ctx.dataDir, created.id);

  ctx.fake.guestMemory.set(paths.directory, {
    baseMib: 256,
    pluggedMib: 512,
    requestedMib: 512,
    usedMib: 700,
    unplugFloorMib: 512,
  });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });

  const sleptMeta = await readSleepMeta(ctx.db, paths.impId);

  expect(sleptMeta).toBeNull();
});

test('it keeps memory.max at the plugged size across a sleep and a wake', async () => {
  const root = await mkdtemp(join(tmpdir(), 'imp-elastic-cgroups-'));

  onTestFinished(() => rm(root, { recursive: true, force: true }));

  await mkdir(join(root, 'imps'));
  await writeFile(join(root, 'imps', 'cgroup.subtree_control'), 'cpu memory\n');

  const ctx = await setupTest({ cgroups: createCpuCgroups({ root }) });

  await ctx.createTestImage('ubuntu');

  ctx.fake.agent.version = '0.17.0';

  const created = await ctx.impd.imps.createImp({
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 1024,
  });

  const started = await readImpById(ctx.db, created.id);

  const paths = buildImpPaths(ctx.dataDir, created.id);
  const group = join(root, 'imps', created.id);
  const procsPath = join(group, 'cgroup.procs');
  const limitPath = join(group, 'memory.max');

  invariant(started);

  const oldPID = getStubPid(ctx.fake, started);

  await writeFile(procsPath, `${String(oldPID)}\n`);

  ctx.fake.guestMemory.set(paths.directory, {
    baseMib: 256,
    pluggedMib: 0,
    requestedMib: 0,
    usedMib: 200,
    unplugFloorMib: 0,
  });

  await ctx.impd.governed.memory.runTick();

  const before = await readFile(limitPath, 'utf8');

  await ctx.impd.imps.sleepImp({ kind: 'name', name: 'dev' });

  invariant(!ctx.fake.alive.has(oldPID));

  await writeFile(procsPath, '');

  await ctx.impd.imps.wakeImp({ kind: 'name', name: 'dev' });

  const woken = await readImpById(ctx.db, created.id);

  invariant(woken && woken.vmId !== started.vmId);

  await writeFile(procsPath, `${String(getStubPid(ctx.fake, woken))}\n`);

  const after = await readFile(limitPath, 'utf8');

  expect({ before, after }).toStrictEqual({
    before: buildMemoryMax(512),
    after: buildMemoryMax(512),
  });
});

test.each([
  { cgroup: 'removed', canRemove: true },
  { cgroup: 'retained empty', canRemove: false },
])(
  'it sets memory.max back to the memory on a cold boot after a stop with its cgroup $cgroup',
  async (row) => {
    const root = await mkdtemp(join(tmpdir(), 'imp-elastic-cgroups-'));

    onTestFinished(() => rm(root, { recursive: true, force: true }));

    await mkdir(join(root, 'imps'));
    await writeFile(join(root, 'imps', 'cgroup.subtree_control'), 'cpu memory\n');

    const processes: { alive?: ReadonlySet<number> } = {};

    const cgroups = createCpuCgroups({
      root,
      rmdir: (directory) => {
        const procsPath = join(directory, 'cgroup.procs');
        const members = readFileSync(procsPath, 'utf8').match(/\S+/gu) ?? [];
        const alive = processes.alive;

        invariant(alive);
        invariant(members.every((pid) => !alive.has(Number(pid))));
        writeFileSync(procsPath, '');

        if (!row.canRemove) {
          throw Object.assign(new Error('permission denied removing cgroup'), { code: 'EACCES' });
        }

        rmSync(directory, { recursive: true });
      },
    });

    const ctx = await setupTest({ cgroups });

    processes.alive = ctx.fake.alive;

    await ctx.createTestImage('ubuntu');

    ctx.fake.agent.version = '0.17.0';

    const created = await ctx.impd.imps.createImp({
      name: 'dev',
      memoryMib: 256,
      maxMemoryMib: 1024,
    });

    const started = await readImpById(ctx.db, created.id);

    const paths = buildImpPaths(ctx.dataDir, created.id);
    const group = join(root, 'imps', created.id);
    const procsPath = join(group, 'cgroup.procs');
    const limitPath = join(group, 'memory.max');

    invariant(started);

    const oldPID = getStubPid(ctx.fake, started);

    await writeFile(procsPath, `${String(oldPID)}\n`);

    ctx.fake.guestMemory.set(paths.directory, {
      baseMib: 256,
      pluggedMib: 0,
      requestedMib: 0,
      usedMib: 200,
      unplugFloorMib: 0,
    });

    await ctx.impd.governed.memory.runTick();

    const before = await readFile(limitPath, 'utf8');

    await ctx.impd.imps.stopImp({ kind: 'name', name: 'dev' });

    const didRemoveCgroup = !existsSync(group);

    await ctx.impd.imps.startImp({ kind: 'name', name: 'dev' });

    const restarted = await readImpById(ctx.db, created.id);

    invariant(restarted && restarted.vmId !== started.vmId);

    await writeFile(procsPath, `${String(getStubPid(ctx.fake, restarted))}\n`);

    const after = await readFile(limitPath, 'utf8');

    expect({ before, didRemoveCgroup, after }).toStrictEqual({
      before: buildMemoryMax(512),
      didRemoveCgroup: row.canRemove,
      after: buildMemoryMax(256),
    });
  },
);

test('it allows on adopt after a restart what the guest holds', async () => {
  const root = await mkdtemp(join(tmpdir(), 'imp-elastic-cgroups-'));

  await mkdir(join(root, 'imps'));
  await writeFile(join(root, 'imps', 'cgroup.subtree_control'), 'cpu memory\n');

  const ctx = await setupTest({ cgroups: createCpuCgroups({ root }) });

  await ctx.createTestImage('ubuntu');

  onTestFinished(() => rm(root, { recursive: true, force: true }));

  const created = await ctx.impd.imps.createImp({
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 1024,
  });

  const paths = buildImpPaths(ctx.dataDir, created.id);

  ctx.fake.guestMemory.set(paths.directory, {
    baseMib: 256,
    pluggedMib: 512,
    requestedMib: 512,
    usedMib: 700,
    unplugFloorMib: 512,
  });

  await ctx.restartImpd();

  const memoryMax = await readFile(join(root, 'imps', created.id, 'memory.max'), 'utf8');

  expect(memoryMax).toBe(buildMemoryMax(768));
});

test('it never limits a guest below its plugged memory in a sleep before any tick after a restart', async () => {
  const stub = buildStubCpuCgroups();

  const ctx = await setupTest({ cgroups: stub.cgroups });

  await ctx.createTestImage('ubuntu');

  const created = await ctx.impd.imps.createImp({
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 1024,
  });

  const paths = buildImpPaths(ctx.dataDir, created.id);

  ctx.fake.guestMemory.set(paths.directory, {
    baseMib: 256,
    pluggedMib: 512,
    requestedMib: 512,
    usedMib: 700,
    unplugFloorMib: 512,
  });

  // a new process keeps no guest sizes in memory
  stub.forgetProcessState();

  stub.memoryMaxWrites.length = 0;

  const restarted = await ctx.restartImpd();

  await restarted.imps.sleepImp({ kind: 'name', name: 'dev' });

  const writes = stub.memoryMaxWrites.filter((write) => write.impId === created.id);

  expect(writes).not.toBeEmpty();
  expect(writes).toSatisfyAll((write: (typeof writes)[number]) => write.guestMib === 768);

  const sleptMeta = await readSleepMeta(ctx.db, paths.impId);

  expect(sleptMeta).toMatchObject({ pluggedMib: 512 });
});

test('it never grows an elastic imp whose agent predates elastic memory, and logs why', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, {
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 1024,
  });

  const paths = buildImpPaths(ctx.dataDir, created.id);

  ctx.fake.guestMemory.set(paths.directory, {
    baseMib: 256,
    pluggedMib: 0,
    requestedMib: 0,
    usedMib: 200,
    unplugFloorMib: 0,
  });

  await ctx.impd.governed.memory.runTick();

  expect(ctx.fake.guestMemory.get(paths.directory)?.pluggedMib).toBe(0);

  expect(ctx.logs).toSatisfyAny((line: string) =>
    /^INFO impd\.imps imp=dev memory low, not grown.*the imp's agent has no elastic memory/u.test(
      line,
    ),
  );
});
