import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createStubUffdHandler } from '@impz/testing/stand-in/vm/create-stub-uffd-handler';
import { systemClock, toTagged } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import type { ImpID } from '../../core/tables/types';
import { readStartTicks, stopPid } from '../../platform/process/read-stat-fields';
import { createVmFixture } from '../../test-utils/vm/create-vm-fixture';
import { killVmDriver } from '../../test-utils/vm/kill-vm-driver';
import { runVmReplay } from '../../test-utils/vm/run-vm-replay';
import { startDriverGuest } from '../../test-utils/vm/start-driver-guest';
import { createCpuCgroups } from '../../vm/backends/firecracker/cpu-cgroups';
import { createGroupLaunch } from '../../vm/backends/firecracker/create-group-launch';
import type { GroupProcess } from '../../vm/backends/firecracker/group-record';
import { readGroupRecord } from '../../vm/backends/firecracker/group-record';
import { probeProcessAlive } from '../../vm/backends/firecracker/start-firecracker';
import { startUffdHandler } from '../../vm/backends/firecracker/start-uffd-handler';
import { VmSurvivedError } from '../../vm/imps-contract/vm-survived-error';
import { buildTemplateWorkDirectory } from '../../vm/storage/build-imp-paths';
import { buildVmPaths } from '../../vm/storage/vm-paths';
import { createLinuxHostDriver } from '../host/create-linux-host-driver';

function setupTest() {
  const directory = mkdtempSync('/tmp/vm-cut-');
  const kernel = process.env['VM_TEST_KERNEL'] ?? '';
  const fixture = createVmFixture(directory, kernel);

  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  stack.defer(async () => {
    await fixture.driver.stop('v_reed', { isGraceful: false });

    rmSync(directory, { force: true, recursive: true });
  });

  return { ...fixture, directory, kernel, stack };
}

test('it finds a launch cut before any imp row exists and reuses the process', async () => {
  const ctx = setupTest();
  const original: (GroupProcess | null | undefined)[] = [];

  await runVmReplay(ctx.directory, ctx.kernel, 'launch', () => {
    original.push(readGroupRecord(ctx.paths)?.vmm);
  });

  const record = readGroupRecord(ctx.paths);

  expect([
    await ctx.driver.listVMs(),
    record?.vmm,
    probeProcessAlive(record?.vmm?.pid ?? 0, ctx.paths.apiSocket),
  ]).toStrictEqual([[{ impID: toTagged<ImpID>('reed'), vmID: 'v_reed' }], original[0], true]);
});

test.each([
  { call: 'inspect', value: 'paused', phase: 'paused' },
  {
    call: 'listMemoryVMs',
    value: [{ impID: toTagged<ImpID>('reed'), vmID: 'v_reed' }],
    phase: 'paused',
  },
  { call: 'listVMs', value: [{ impID: toTagged<ImpID>('reed'), vmID: 'v_reed' }], phase: 'paused' },
  { call: 'resume', value: undefined, phase: 'running' },
  { call: 'stop', value: 'stopped', phase: 'gone' },
] as const)('it replays $call after a kill against the same paused VM', async (row) => {
  const ctx = setupTest();

  await ctx.start();
  await ctx.driver.pause('v_reed');

  const result = await runVmReplay(ctx.directory, ctx.kernel, row.call);

  expect(result).toStrictEqual({ first: row.value, second: row.value, phase: row.phase });
});

test('it pauses the same running VM across a restart', async () => {
  const ctx = setupTest();

  await ctx.start();

  await runVmReplay(ctx.directory, ctx.kernel, 'pause');

  const state = await ctx.api.readInstanceState();

  expect(state).toBe('Paused');
});

test('it refuses a new launch on a running VM’s disk', async () => {
  const ctx = setupTest();

  await ctx.start();

  await expect(ctx.launch('v_other')).rejects.toThrow(VmSurvivedError);

  const found = await ctx.driver.listVMs();

  expect(found).toStrictEqual([{ impID: toTagged<ImpID>('reed'), vmID: 'v_reed' }]);
});

test('it leaves a replacement VM running when a stale driver stops the old ID', async () => {
  const ctx = setupTest();

  await ctx.start();

  const current = createVmFixture(ctx.directory, ctx.kernel);

  await current.driver.stop('v_reed', { isGraceful: false });
  await current.launch('v_new');

  ctx.stack.defer(async () => {
    await current.driver.stop('v_new', { isGraceful: false });
  });

  const record = readGroupRecord(ctx.paths);

  invariant(record?.vmm);

  const outcome = await ctx.driver.stop('v_reed', { isGraceful: false });
  const oldPhase = await ctx.driver.inspect('v_reed');

  expect([
    outcome,
    oldPhase,
    readGroupRecord(ctx.paths),
    probeProcessAlive(record.vmm.pid, ctx.paths.apiSocket),
  ]).toStrictEqual(['stopped', 'gone', record, true]);
});

test('it lists a process without a record and leaves it alone when ownership is unknown', async () => {
  const ctx = setupTest();

  await ctx.start();

  const record = readGroupRecord(ctx.paths);

  invariant(record?.vmm);

  ctx.groups.remove(ctx.paths);

  ctx.stack.defer(() => {
    ctx.groups.write(ctx.paths, record);
  });

  const found = await ctx.driver.listVMs();
  const [live] = await ctx.driver.listMemoryVMs();

  invariant(live);

  const host = createLinuxHostDriver({
    dataDir: ctx.directory,
    cgroups: createCpuCgroups({ root: ctx.directory }),
    groups: ctx.groups,
    ksmHeadroomPercent: null,
  });

  const first = await host.driver.readVmMemory(live.vmID, 'exact');
  const again = await host.driver.readVmMemory(live.vmID, 'cheap');

  expect(first?.ramMib).toBeGreaterThan(0);
  expect(again?.ramMib).toBeGreaterThan(0);
  expect(live.impID).toBeNull();
  expect(ctx.groups.read(live.vmID)).toBeNull();

  await expect(
    host.forVM(live.vmID).setLimits('reed', { cpuWeight: 100, cpuLimit: null }),
  ).rejects.toThrow('no longer running');

  invariant(found[0]);

  const phase = await ctx.driver.inspect(found[0].vmID);
  const outcome = await ctx.driver.stop('v_reed', { isGraceful: false });

  expect([
    found,
    outcome,
    phase,
    readGroupRecord(ctx.paths),
    probeProcessAlive(record.vmm.pid, ctx.paths.apiSocket),
  ]).toStrictEqual([
    [{ vmID: expect.any(String), impID: toTagged<ImpID>('reed') }],
    'survived',
    'unresponsive',
    null,
    true,
  ]);
});

test.each([true, false])(
  'it refuses a launch while the handler alone still runs (recorded %s)',
  async (recorded) => {
    const ctx = setupTest();
    const handler = createStubUffdHandler(ctx.directory);
    const memFile = join(ctx.directory, 'mem');

    mkdirSync(ctx.paths.runDir, { recursive: true });
    writeFileSync(memFile, 'pages');

    const group = createGroupLaunch(ctx.groups, ctx.paths, {
      vmId: 'v_reed',
      jailUid: null,
      isJailed: false,
    });

    group.begin();

    const pid = await startUffdHandler({
      spawn: Bun.spawn,
      clock: systemClock,
      handlerBin: handler.path,
      paths: ctx.paths,
      memFile,
      jail: null,
      cgroup: null,
    });

    const ticks = readStartTicks(pid);

    ctx.stack.defer(() => {
      if (readStartTicks(pid) === ticks) {
        stopPid(pid);
      }
    });

    const save = recorded ? group.setPageHandler : () => {};

    save(pid);
    rmSync(ctx.paths.uffdPidFile);

    await expect(ctx.launch('v_new')).rejects.toThrow(VmSurvivedError);

    const kept = readGroupRecord(ctx.paths);

    await ctx.driver.stop('v_reed', { isGraceful: false });

    expect([kept?.vmId, probeProcessAlive(pid, ctx.paths.uffdSocket)]).toStrictEqual([
      'v_reed',
      false,
    ]);
  },
);

test('it finds the original launch ID of a legacy VM whose group has no recorded PID', async () => {
  const ctx = setupTest();

  await ctx.launch('v_reed');

  const record = readGroupRecord(ctx.paths);

  invariant(record?.vmm);

  const { stage: _, ...legacy } = record;

  ctx.groups.write(ctx.paths, { ...legacy, vmm: null });

  await ctx.launch('v_reed');

  expect([await ctx.driver.listVMs(), readGroupRecord(ctx.paths)?.vmm]).toStrictEqual([
    [{ impID: toTagged<ImpID>('reed'), vmID: 'v_reed' }],
    record.vmm,
  ]);
});

test('it can relaunch after a kill before the group recorded the gated child', async () => {
  const ctx = setupTest();

  await killVmDriver(ctx.directory, ctx.kernel, 'launch', 'spawned');

  const pid = ctx.runner.readPid(ctx.paths);

  invariant(pid !== null);

  await waitFor(() => {
    expect(readStartTicks(pid, '/proc', true)).toBeNull();
  });

  const pending = readGroupRecord(ctx.paths);

  await ctx.launch('v_reed');

  expect([pending?.vmm, readGroupRecord(ctx.paths)?.stage]).toStrictEqual([null, 'launched']);
});

test('it recovers a resume that reached Firecracker before impd recorded the running stage', async () => {
  const ctx = setupTest();

  await ctx.start();
  await ctx.driver.pause('v_reed');

  await killVmDriver(ctx.directory, ctx.kernel, 'resume', 'resumed');

  const pending = readGroupRecord(ctx.paths);
  const recovered = createVmFixture(ctx.directory, ctx.kernel);

  await recovered.driver.resume('v_reed');

  const state = await ctx.api.readInstanceState();

  expect([pending?.resuming, readGroupRecord(ctx.paths)?.stage, state]).toStrictEqual([
    true,
    'started',
    'Running',
  ]);
});

test('it lists a template launch without naming an imp after a restart', async () => {
  const ctx = setupTest();
  const paths = buildVmPaths(buildTemplateWorkDirectory(ctx.directory, 'orchid'));

  mkdirSync(paths.runDir, { recursive: true });

  const launch = createGroupLaunch(
    ctx.groups,
    { ...paths, impId: 'tpl-build' },
    { vmId: 'v_template', jailUid: null, isJailed: false },
  );

  launch.begin();

  const recovered = createVmFixture(ctx.directory, ctx.kernel);

  const found = await recovered.driver.listVMs();
  const live = await recovered.driver.listMemoryVMs();

  expect(live).toBeEmpty();
  expect(found).toStrictEqual([{ impID: null, vmID: 'v_template' }]);
});

test('it finishes the same interrupted launch after the recorded VM was released', async () => {
  const ctx = setupTest();

  await killVmDriver(ctx.directory, ctx.kernel, 'launch', 'recorded');

  await waitFor(async () => {
    const found = await ctx.driver.listVMs();

    expect(found).toHaveLength(1);

    const pid = ctx.runner.readPid(ctx.paths);

    invariant(pid !== null && ctx.runner.probeVmAlive(pid, ctx.paths));
  });

  const pid = ctx.runner.readPid(ctx.paths);

  invariant(pid !== null);

  const startTicks = readStartTicks(pid);

  invariant(startTicks !== null);

  await ctx.launch('v_reed');

  const record = readGroupRecord(ctx.paths);

  expect([record?.stage, record?.vmm]).toStrictEqual(['launched', { pid, startTicks }]);
});

test('it resumes a VM another driver paused after this driver cached the running stage', async () => {
  const ctx = setupTest();

  await ctx.start();

  const other = createVmFixture(ctx.directory, ctx.kernel);

  await other.driver.pause('v_reed');
  await ctx.driver.resume('v_reed');

  const state = await ctx.api.readInstanceState();

  expect(state).toBe('Running');
});

test.each(['owner', 'ticks'] as const)(
  'it keeps a live VM and its disk when reading its %s fails and retries stop',
  async (missing) => {
    const ctx = setupTest();

    await ctx.start();

    const changes =
      missing === 'owner'
        ? { readVmOwner: () => ({ uid: null, cgroup: null }) }
        : { readVmStartTicks: () => null };

    const uncertain = ctx.createDriver(changes);

    const outcome = await uncertain.stop('v_reed', { isGraceful: false });

    const record = readGroupRecord(ctx.paths);

    await expect(ctx.launch('v_new')).rejects.toThrow(VmSurvivedError);

    const retry = await ctx.driver.stop('v_reed', { isGraceful: false });

    expect([outcome, record?.vmId, retry, readGroupRecord(ctx.paths)]).toStrictEqual([
      'survived',
      'v_reed',
      'stopped',
      null,
    ]);
  },
);

test('it rejects an incomplete scan without replacing the last process identity', async () => {
  const ctx = setupTest();

  const driver = ctx.createDriver({
    listVms: () => [
      { pid: 101, apiSocket: ctx.paths.apiSocket, owner: { uid: null, cgroup: null } },
    ],
    readVmStartTicks: () => 7,
  });

  const [first] = await driver.listMemoryVMs();

  invariant(first);

  const partial = ctx.createDriver({
    listVms: (strict) => {
      invariant(strict === true);
      throw new Error('cannot read the process table');
    },
  });

  await expect(partial.listMemoryVMs()).rejects.toThrow('cannot read the process table');

  expect(ctx.groups.readSighting(first.vmID)).toMatchObject({ pid: 101, startTicks: 7 });
});

test('it reports both processes sharing an unfinished launch socket and a template with no record', async () => {
  const ctx = setupTest();

  mkdirSync(ctx.paths.runDir, { recursive: true });

  const launch = createGroupLaunch(ctx.groups, ctx.paths, {
    vmId: 'v_reed',
    jailUid: null,
    isJailed: false,
  });

  launch.begin();

  const template = buildVmPaths(buildTemplateWorkDirectory(ctx.directory, 'pine'));
  const owner = { uid: null, cgroup: null };

  const driver = ctx.createDriver({
    listVms: () => [
      { pid: 101, apiSocket: ctx.paths.apiSocket, owner },
      { pid: 102, apiSocket: ctx.paths.apiSocket, owner },
      { pid: 103, apiSocket: template.apiSocket, owner },
    ],
    readVmStartTicks: () => 7,
  });

  const found = await driver.listVMs();
  const live = await driver.listMemoryVMs();

  expect(live).toStrictEqual([
    { vmID: expect.stringContaining('101:7'), impID: null, socketImpID: toTagged<ImpID>('reed') },
    { vmID: expect.stringContaining('102:7'), impID: null, socketImpID: toTagged<ImpID>('reed') },
    { vmID: expect.stringContaining('103:7'), impID: null },
  ]);

  expect(found).toStrictEqual([
    { vmID: 'v_reed', impID: toTagged<ImpID>('reed') },
    { vmID: expect.stringContaining('102:7'), impID: toTagged<ImpID>('reed') },
    { vmID: expect.stringContaining('103:7'), impID: null },
  ]);
});

test('it retries stop against a surviving process before allowing new disk access', async () => {
  const ctx = setupTest();

  await ctx.start();

  const holder = ctx.createDriver({ stopVm: (pid) => Promise.reject(new VmSurvivedError(pid)) });

  const first = await holder.stop('v_reed', { isGraceful: false });

  await expect(ctx.launch('v_new')).rejects.toThrow(VmSurvivedError);

  const second = await ctx.driver.stop('v_reed', { isGraceful: false });

  const record = readGroupRecord(ctx.paths);

  expect([first, second, record]).toStrictEqual(['survived', 'stopped', null]);
});

test('it makes one ownership decision and never releases a live VM if a second read would fail', async () => {
  const ctx = setupTest();

  await ctx.start();

  let reads = 0;

  const driver = ctx.createDriver({
    readVmOwner: (pid) => {
      reads += 1;

      return reads === 1 ? ctx.runner.readVmOwner(pid) : { uid: null, cgroup: null };
    },
  });

  const record = readGroupRecord(ctx.paths);

  invariant(record?.vmm);

  const outcome = await driver.stop('v_reed', { isGraceful: false });

  expect([outcome, reads, probeProcessAlive(record.vmm.pid, ctx.paths.apiSocket)]).toStrictEqual([
    'stopped',
    1,
    false,
  ]);
});

test.each(['dialAgent', 'readGuestMemory'] as const)(
  'it repeats %s after a kill on either side of its effect',
  async (call) => {
    const ctx = setupTest();

    await startDriverGuest(ctx);

    await waitFor(async () => {
      const stats = await ctx.api.readBalloonStats();

      expect(stats.totalMib).toBeGreaterThan(0);
    });

    const replay = await runVmReplay(ctx.directory, ctx.kernel, call);

    expect(replay).toStrictEqual({ first: true, second: true, phase: 'running' });
  },
);

test('it repeats the same memory request after each interruption', async () => {
  const ctx = setupTest();

  await startDriverGuest(ctx);
  await runVmReplay(ctx.directory, ctx.kernel, 'requestPluggedMib');

  const state = await ctx.api.readHotplugMemory();

  expect(state.requestedMib).toBe(32);
});

test('it refreshes and grows the same guest disk after each interruption', async () => {
  const ctx = setupTest();

  await startDriverGuest(ctx);

  truncateSync(ctx.paths.disk, 96 * 1024 * 1024);

  const replay = await runVmReplay(ctx.directory, ctx.kernel, 'growDisk');

  expect(replay).toStrictEqual({ first: undefined, second: undefined, phase: 'running' });
});

test.each([true, false])(
  'it matches the owner of an incomplete launch regardless of process order (foreign first %s)',
  async (foreignFirst) => {
    const ctx = setupTest();

    mkdirSync(ctx.paths.runDir, { recursive: true });

    const launch = createGroupLaunch(ctx.groups, ctx.paths, {
      vmId: 'v_reed',
      jailUid: 900_001,
      isJailed: true,
    });

    launch.begin();

    const owned = {
      pid: 114,
      apiSocket: ctx.paths.apiSocket,
      owner: { uid: 900_001, cgroup: '/imps/reed' },
    };

    const foreign = {
      pid: 115,
      apiSocket: ctx.paths.apiSocket,
      owner: { uid: 900_002, cgroup: '/imps/foreign' },
    };

    const driver = ctx.createDriver({
      listVms: () => (foreignFirst ? [foreign, owned] : [owned, foreign]),
      readVmStartTicks: () => 22,
    });

    const found = await driver.listVMs();
    const outcome = await driver.stop('v_unrelated', { isGraceful: false });

    expect({ found, outcome }).toStrictEqual({
      found: [
        { vmID: 'v_reed', impID: toTagged<ImpID>('reed') },
        { vmID: expect.stringContaining('115:22'), impID: toTagged<ImpID>('reed') },
      ],
      outcome: 'stopped',
    });
  },
);

test('it claims the guest of the VM that the ID names, with the disk and the identity it was given', async () => {
  const ctx = setupTest();
  const claims: unknown[] = [];

  await ctx.start();

  const driver = ctx.createDriver({
    claimParkedGuest: (group, paths, request) => {
      claims.push({ vmID: group.vmId, apiSocket: paths.apiSocket, request });

      return Promise.resolve({ patch: 1, claim: 2 });
    },
  });

  const identity = {
    id: 'reed',
    hostname: 'reed',
    ip: '10.100.0.2',
    gw: '10.100.0.1',
    ip6: null,
    gw6: null,
    dns: [],
    mac: '06:00:0a:64:00:02',
    seed: new Uint8Array(32),
    isIdentityReset: true,
  };

  const timings = await driver.templates?.claim(
    'v_reed',
    { path: '/disks/reed.ext4', bytes: 4096 },
    identity,
  );

  expect({ timings, claims }).toStrictEqual({
    timings: { patch: 1, claim: 2 },
    claims: [
      {
        vmID: 'v_reed',
        apiSocket: ctx.paths.apiSocket,
        request: { claim: identity, diskPath: '/disks/reed.ext4', diskBytes: 4096 },
      },
    ],
  });
});

test('it refuses to claim a VM that no longer runs', async () => {
  const ctx = setupTest();

  const claiming = ctx.driver.templates?.claim(
    'v_gone',
    { path: '/disks/reed.ext4', bytes: 4096 },
    {
      id: 'reed',
      hostname: 'reed',
      ip: '10.100.0.2',
      gw: '10.100.0.1',
      ip6: null,
      gw6: null,
      dns: [],
      mac: '06:00:0a:64:00:02',
      seed: new Uint8Array(32),
      isIdentityReset: true,
    },
  );

  await expect(claiming).rejects.toThrow('v_gone');
});

test('it omits a VM that exits before its start time can be read', async () => {
  const ctx = setupTest();

  const driver = ctx.createDriver({
    listVms: () => [
      { pid: 101, apiSocket: ctx.paths.apiSocket, owner: { uid: null, cgroup: null } },
    ],
    readVmStartTicks: () => null,
  });

  const live = await driver.listMemoryVMs();

  expect(live).toStrictEqual([]);
});

test('it excludes a confirmed exit from the strict scan used to check if a disk is free', () => {
  const ctx = setupTest();

  const driver = ctx.createDriver({
    listVms: () => [
      { pid: 101, apiSocket: ctx.paths.apiSocket, owner: { uid: null, cgroup: null } },
    ],
    readVmStartTicks: () => null,
  });

  const scan = driver.scan(true);

  expect(scan).toStrictEqual({ processes: [], vms: [], strays: [] });
});
