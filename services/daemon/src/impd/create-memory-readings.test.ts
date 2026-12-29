import { expect, onTestFinished, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readOperationsOfKind } from '@impz/durable';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { createLinuxHostDriver } from '../drivers/host/create-linux-host-driver';
import { readImpById } from '../platform/db/list-imps';
import { REMOVE_KIND } from '../platform/db/read-open-removals';
import { readStartTicks } from '../platform/process/read-stat-fields';
import { createTestDatabase } from '../test-utils/platform/create-test-database';
import { seedImpFact } from '../test-utils/platform/seed-imp-fact';
import { seedOperation } from '../test-utils/platform/seed-operation';
import { seedRunningImp } from '../test-utils/platform/seed-running-imp';
import { buildMockHostIdentity } from '../test-utils/vm/build-mock-host-identity';
import { buildTestVmPaths } from '../test-utils/vm/build-test-vm-paths';
import { createVmFixture } from '../test-utils/vm/create-vm-fixture';
import { createCpuCgroups } from '../vm/backends/firecracker/cpu-cgroups';
import { readGroupRecord } from '../vm/backends/firecracker/group-record';
import { listFirecrackers } from '../vm/backends/firecracker/start-firecracker';
import { BOOT_KIND, BootParamsSchema } from '../vm/runtime/boot-params';
import { FORK_KIND } from '../vm/runtime/fork-params';
import { SLEEP_KIND } from '../vm/runtime/sleep-params';
import { TEMPLATE_RESTORE_KIND, WAKE_KIND, WakeParamsSchema } from '../vm/runtime/wake-params';
import { writeVmIdentity } from '../vm/sleep/vm-identity';
import { createMemoryReadings } from './create-memory-readings';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const startImpd = async () => {
    const ctx = await startTestImpd(stack, {
      env: { IMP_BOOT_TEMPLATES: 'true', IMP_GUEST_NETNS: 'true' },
    });

    await ctx.createTestImage('base');

    const admit = spyOn(ctx.governor, 'admit');

    onTestFinished(() => {
      admit.mockRestore();
    });

    const create = (name: string) =>
      createReadyImp(ctx.client, { name, vcpus: 1, memoryMib: 512, image: 'base' });

    const readIDs = async (id: string) => {
      const row = await readImpById(ctx.db, id);

      const group = readGroupRecord(buildTestVmPaths(ctx.dataDir, id));

      const inventory = await ctx.impd.governed.readVmInventory();

      const guest = inventory.find((vm) => vm.imp?.id === id);

      return { row: row?.vmId, group: group?.vmId, measured: guest?.vmID };
    };

    return Object.assign(ctx, { admit, create, readIDs });
  };

  const createInventory = async () => {
    const dataDir = mkdtempSync('/tmp/memory-inventory-');

    stack.defer(() => {
      rmSync(dataDir, { recursive: true, force: true });
    });

    const ctx = await createTestDatabase();

    const fixture = createVmFixture(dataDir, '');
    const groups = fixture.groups;
    const paths = fixture.paths;
    const procRoot = join(dataDir, 'proc');
    const vmm = { pid: 70, startTicks: 31 };

    interface ProcessFixture {
      readonly pid: number;
      readonly startTicks: number | null;
      readonly executable: string;
      readonly ramMib: number | null;
      readonly isOwnerUnreadable?: boolean;
      readonly apiSocket?: string;
    }

    const writeProcess = (vm: ProcessFixture): void => {
      const directory = join(procRoot, String(vm.pid));

      mkdirSync(directory, { recursive: true });

      const stat = join(directory, 'stat');

      if (vm.startTicks === null) {
        mkdirSync(stat);
      } else {
        writeFileSync(stat, `${vm.pid} (${vm.executable}) S ${'0 '.repeat(18)}${vm.startTicks}`);
      }

      writeFileSync(
        join(directory, 'cmdline'),
        `${vm.executable}\0--api-sock\0${vm.apiSocket ?? paths.apiSocket}\0`,
      );

      const cgroup = join(directory, 'cgroup');

      if (vm.isOwnerUnreadable === true) {
        mkdirSync(cgroup);
      } else {
        writeFileSync(cgroup, '0::/imps/reed\n');
      }

      writeFileSync(join(directory, 'status'), 'HugetlbPages: 0 kB\n');

      const rollup = join(directory, 'smaps_rollup');

      if (vm.ramMib === null) {
        mkdirSync(rollup);
      } else {
        writeFileSync(rollup, `Pss_Anon: ${vm.ramMib * 1024} kB\n`);
      }
    };

    mkdirSync(paths.runDir, { recursive: true });
    writeProcess({ ...vmm, executable: 'firecracker', ramMib: 300 });

    const driver = fixture.createDriver({
      listVms: (strict) => listFirecrackers(procRoot, strict),
      readVmStartTicks: (pid, strict) => readStartTicks(pid, procRoot, strict),
    });

    const scan: { after?: () => void } = {};

    const host = createLinuxHostDriver({
      dataDir,
      groups,
      procRoot,
      sysRoot: join(dataDir, 'sys'),
      cgroups: createCpuCgroups({ root: join(dataDir, 'cgroups') }),
      ksmHeadroomPercent: null,
    });

    const readings = createMemoryReadings({
      db: ctx.db,
      dataDir,
      groups,
      host: host.resources,
      readVmStartTicks: (pid) => readStartTicks(pid, procRoot, true),
      vms: {
        listMemoryVMs: async () => {
          const found = await driver.listMemoryVMs();

          scan.after?.();

          return found;
        },
        probeDiskFree: (id) =>
          driver
            .scan(true)
            .processes.every((vm) => id !== paths.impId || vm.apiSocket !== paths.apiSocket),
        hotplug: null,
      },
      findImpHandle: () => null,
      getPoolChargeMib: (imp) => imp.maxMemoryMib,
    });

    return { ...ctx, groups, paths, vmm, readings, scan, writeProcess };
  };

  return { startImpd, createInventory };
}

test('it admits the exact VM it records and measures on a kernel boot and a later wake', async () => {
  const ctx = await setupTest().startImpd();
  const made = await ctx.create('elm');
  const [boot] = await readOperationsOfKind(ctx.db, BOOT_KIND);

  const original = BootParamsSchema.parse(boot?.params);

  const before = await ctx.readIDs(made.id);

  expect(before).toStrictEqual({
    row: original.vmId,
    group: original.vmId,
    measured: original.vmId,
  });

  await ctx.client.imps.sleep({ name: 'elm' });

  const sleeping = await ctx.impd.governed.readVmInventory();

  expect(sleeping).toBeEmpty();

  await ctx.client.imps.wake({ name: 'elm' });

  const [wake] = await readOperationsOfKind(ctx.db, WAKE_KIND);

  const replacement = WakeParamsSchema.parse(wake?.params);

  const after = await ctx.readIDs(made.id);

  expect(after).toStrictEqual({
    row: replacement.vmId,
    group: replacement.vmId,
    measured: replacement.vmId,
  });

  expect(replacement.vmId).not.toBe(original.vmId);

  expect(ctx.admit.mock.calls.map(([request]) => request.vmId)).toStrictEqual([
    original.vmId,
    replacement.vmId,
  ]);
});

test('it starts a distinct kernel VM when the admitted template restore fails', async () => {
  const ctx = await setupTest().startImpd();

  const templates = ctx.imps.bootTemplates;

  invariant(templates);

  await templates.buildTemplate({ vcpus: 1, memoryMib: 512 });

  ctx.fake.queue('restore', 'fail');

  const made = await ctx.create('ash');
  const [restore] = await readOperationsOfKind(ctx.db, TEMPLATE_RESTORE_KIND);

  const failed = WakeParamsSchema.parse(restore?.params);

  const [boot] = await readOperationsOfKind(ctx.db, BOOT_KIND);

  const next = BootParamsSchema.parse(boot?.params);

  const ids = await ctx.readIDs(made.id);

  expect(
    ctx.admit.mock.calls.map(([request]) => request).filter((request) => request.id === made.id),
  ).toMatchObject([{ vmId: failed.vmId }]);

  expect(next.vmId).not.toBe(failed.vmId);
  expect(ids).toStrictEqual({ row: next.vmId, group: next.vmId, measured: next.vmId });
});

test('it charges 300 MiB once for a live removal with no group record', async () => {
  const ctx = await setupTest().createInventory();
  const imp = await seedRunningImp(ctx, { id: 'reed', memoryMib: 512, maxMemoryMib: 1024 });

  await seedOperation(ctx.db, {
    kind: REMOVE_KIND,
    params: { vmIds: ['v_active'] },
    targetId: imp.id,
    state: 'queued',
    nowMs: 1000,
  });

  const found = await ctx.readings.readInventory();

  expect(found).toStrictEqual([
    {
      vmID: 'process:reed:70:31',
      imp,
      ramMib: 300,
      pages: 'huge',
      wholeMib: 1024,
      cappedMib: null,
    },
  ]);
});

test.each([
  { case: 'a record with no PID', vmm: null },
  { case: 'a mismatched start time', vmm: { pid: 70, startTicks: 30 } },
  { case: 'a stopped record', vmm: { pid: 70, startTicks: 31 }, stopped: true },
] as const)('it charges a single removal process with $case', async (record) => {
  const ctx = await setupTest().createInventory();
  const imp = await seedRunningImp(ctx, { id: 'reed', memoryMib: 512, maxMemoryMib: 1024 });

  ctx.groups.write(ctx.paths, {
    impId: imp.id,
    vmId: 'v_active',
    jailUid: null,
    vmm: record.vmm,
    jailer: null,
    pageHandler: null,
    apiSocket: ctx.paths.apiSocket,
    ...('stopped' in record && { stopped: record.stopped }),
  });

  await seedOperation(ctx.db, {
    kind: REMOVE_KIND,
    params: { vmIds: ['v_active'] },
    targetId: imp.id,
    state: 'queued',
    nowMs: 1000,
  });

  const found = await ctx.readings.readInventory();

  expect(found).toStrictEqual([
    {
      vmID: 'process:reed:70:31',
      imp,
      ramMib: 300,
      pages: 'huge',
      wholeMib: 1024,
      cappedMib: null,
    },
  ]);
});

test('it charges 1024 MiB for a live VM when its sleep undo is open', async () => {
  const ctx = await setupTest().createInventory();
  const imp = await seedRunningImp(ctx, { id: 'reed', memoryMib: 512, maxMemoryMib: 1024 });

  ctx.groups.write(ctx.paths, {
    impId: imp.id,
    vmId: 'v_active',
    jailUid: null,
    vmm: ctx.vmm,
    jailer: null,
    pageHandler: null,
    apiSocket: ctx.paths.apiSocket,
  });

  await seedOperation(ctx.db, {
    kind: SLEEP_KIND,
    params: { vmId: 'v_active', impId: imp.id },
    targetId: imp.id,
    state: 'undoing',
    nowMs: 1000,
  });

  const found = await ctx.readings.readInventory();

  expect(found).toStrictEqual([
    { vmID: 'v_active', imp, ramMib: 1024, pages: 'huge', wholeMib: 1024, cappedMib: null },
  ]);
});

test('it charges a recorded removal process missed by the scan alongside a temporary sighting', async () => {
  const ctx = await setupTest().createInventory();
  const imp = await seedRunningImp(ctx, { id: 'reed', memoryMib: 512, maxMemoryMib: 1024 });

  const recorded = { pid: 72, startTicks: 41 };

  ctx.writeProcess({ ...recorded, executable: 'custom-vmm', ramMib: 200 });

  ctx.groups.write(ctx.paths, {
    impId: imp.id,
    vmId: 'v_active',
    jailUid: null,
    vmm: recorded,
    jailer: null,
    pageHandler: null,
    apiSocket: ctx.paths.apiSocket,
  });

  await seedOperation(ctx.db, {
    kind: REMOVE_KIND,
    params: { vmIds: ['v_active'] },
    targetId: imp.id,
    state: 'queued',
    nowMs: 1000,
  });

  const found = await ctx.readings.readInventory();

  expect(found).toStrictEqual([
    {
      vmID: 'process:reed:70:31',
      imp,
      ramMib: 300,
      pages: 'huge',
      wholeMib: 1024,
      cappedMib: null,
    },
    { vmID: 'v_active', imp, ramMib: 200, pages: 'huge', wholeMib: 1024, cappedMib: null },
  ]);
});

test('it charges one removal process when its group record appears after the process scan', async () => {
  const ctx = await setupTest().createInventory();
  const imp = await seedRunningImp(ctx, { id: 'reed', memoryMib: 512, maxMemoryMib: 1024 });

  ctx.scan.after = () => {
    ctx.groups.write(ctx.paths, {
      impId: imp.id,
      vmId: 'v_active',
      jailUid: null,
      vmm: ctx.vmm,
      jailer: null,
      pageHandler: null,
      apiSocket: ctx.paths.apiSocket,
    });
  };

  await seedOperation(ctx.db, {
    kind: REMOVE_KIND,
    params: { vmIds: ['v_active'] },
    targetId: imp.id,
    state: 'queued',
    nowMs: 1000,
  });

  const found = await ctx.readings.readInventory();

  expect(found).toStrictEqual([
    {
      vmID: 'process:reed:70:31',
      imp,
      ramMib: 300,
      pages: 'huge',
      wholeMib: 1024,
      cappedMib: null,
    },
  ]);
});

test.each([
  {
    state: 'a distinct process with unreadable RAM',
    processes: [{ pid: 72, startTicks: 41, executable: 'custom-vmm', ramMib: null }],
    recordedRamMib: [1024],
  },
  {
    state: 'a process with unreadable RAM and owner',
    processes: [
      { pid: 72, startTicks: 41, executable: 'custom-vmm', ramMib: null, isOwnerUnreadable: true },
    ],
    recordedRamMib: [1024],
  },
  {
    state: 'an unreadable process start time',
    processes: [{ pid: 72, startTicks: null, executable: 'custom-vmm', ramMib: null }],
    recordedRamMib: [1024],
  },
  { state: 'an exited process', processes: [], recordedRamMib: [] },
  {
    state: 'a reused PID',
    processes: [
      { pid: 72, startTicks: 42, executable: 'unrelated', apiSocket: '/other.sock', ramMib: null },
    ],
    recordedRamMib: [],
  },
])('it accounts for $state beside two removal sightings', async (row) => {
  const ctx = await setupTest().createInventory();
  const imp = await seedRunningImp(ctx, { id: 'reed', memoryMib: 512, maxMemoryMib: 1024 });

  const recorded = { pid: 72, startTicks: 41 };

  ctx.writeProcess({ pid: 71, startTicks: 35, executable: 'firecracker', ramMib: 150 });
  row.processes.forEach(ctx.writeProcess);

  ctx.groups.write(ctx.paths, {
    impId: imp.id,
    vmId: 'v_active',
    jailUid: null,
    vmm: recorded,
    jailer: null,
    pageHandler: null,
    apiSocket: ctx.paths.apiSocket,
  });

  await seedOperation(ctx.db, {
    kind: REMOVE_KIND,
    params: { vmIds: ['v_active'] },
    targetId: imp.id,
    state: 'queued',
    nowMs: 1000,
  });

  const found = await ctx.readings.readInventory();

  const byVM = found.toSorted((left, right) => left.vmID.localeCompare(right.vmID));

  expect(byVM).toStrictEqual([
    {
      vmID: 'process:reed:70:31',
      imp,
      ramMib: 300,
      pages: 'huge',
      wholeMib: 1024,
      cappedMib: null,
    },
    {
      vmID: 'process:reed:71:35',
      imp,
      ramMib: 150,
      pages: 'huge',
      wholeMib: 1024,
      cappedMib: null,
    },
    ...row.recordedRamMib.map((ramMib) => ({
      vmID: 'v_active',
      imp,
      ramMib,
      pages: 'huge' as const,
      wholeMib: 1024,
      cappedMib: null,
    })),
  ]);
});

test.each([
  { kind: SLEEP_KIND, targetId: 'reed' },
  { kind: FORK_KIND, targetId: 'fork' },
])('it keeps the current VM on host pages at maximum RAM when undoing $kind', async (work) => {
  const ctx = await setupTest().createInventory();
  const imp = await seedRunningImp(ctx, { id: 'reed', memoryMib: 512, maxMemoryMib: 1024 });

  ctx.groups.write(ctx.paths, {
    impId: imp.id,
    vmId: 'v_active',
    jailUid: null,
    vmm: ctx.vmm,
    jailer: null,
    pageHandler: null,
    apiSocket: ctx.paths.apiSocket,
  });

  writeVmIdentity(ctx.paths, {
    ...buildMockHostIdentity(),
    agentVersion: '1.0',
    bootReason: null,
    hugePages: 'None',
  });

  await seedOperation(ctx.db, {
    kind: work.kind,
    params: { vmId: 'v_active', impId: imp.id, forkId: 'fork' },
    targetId: work.targetId,
    state: 'undoing',
    nowMs: 1000,
  });

  const found = await ctx.readings.readInventory();

  expect(found).toStrictEqual([{ vmID: 'v_active', imp, ramMib: 1024, pages: 'host' }]);
});

test('it uses host pages when a readable legacy identity omits the page type', async () => {
  const ctx = await setupTest().createInventory();
  const imp = await seedRunningImp(ctx, { id: 'reed', memoryMib: 512, maxMemoryMib: 1024 });

  ctx.groups.write(ctx.paths, {
    impId: imp.id,
    vmId: 'v_active',
    jailUid: null,
    vmm: ctx.vmm,
    jailer: null,
    pageHandler: null,
    apiSocket: ctx.paths.apiSocket,
  });

  writeVmIdentity(ctx.paths, { ...buildMockHostIdentity(), agentVersion: '1.0', bootReason: null });

  const found = await ctx.readings.readInventory();

  expect(found).toStrictEqual([{ vmID: 'v_active', imp, ramMib: 300, pages: 'host' }]);
});

test('it retains a pool charge for an adopted survivor with the previous VM identity file', async () => {
  const ctx = await setupTest().createInventory();
  const original = await seedRunningImp(ctx, { id: 'reed', memoryMib: 512, maxMemoryMib: 1024 });

  writeVmIdentity(ctx.paths, {
    ...buildMockHostIdentity(),
    agentVersion: '1.0',
    bootReason: null,
    hugePages: 'None',
  });

  ctx.groups.write(ctx.paths, {
    impId: original.id,
    vmId: 'v_adopted',
    jailUid: null,
    vmm: ctx.vmm,
    jailer: null,
    pageHandler: null,
    apiSocket: ctx.paths.apiSocket,
  });

  const imp = await seedImpFact(ctx.db, original.id, {
    kind: 'failed',
    survivor: 'v_adopted',
    error: 'could not stop a VM a wake left',
  });

  const found = await ctx.readings.readInventory();

  expect(found).toStrictEqual([
    { vmID: 'v_adopted', imp, ramMib: 1024, pages: 'huge', wholeMib: 1024, cappedMib: null },
  ]);
});
