import { expect, onTestFinished, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { readOperationsOfKind } from '@impz/durable';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { readImpById } from '../platform/db/list-imps';
import { REMOVE_KIND } from '../platform/db/read-open-removals';
import { createTestDatabase } from '../test-utils/platform/create-test-database';
import { seedOperation } from '../test-utils/platform/seed-operation';
import { seedRunningImp } from '../test-utils/platform/seed-running-imp';
import { buildMockHostIdentity } from '../test-utils/vm/build-mock-host-identity';
import { buildStubHostResources } from '../test-utils/vm/build-stub-host-resources';
import { buildTestVmPaths } from '../test-utils/vm/build-test-vm-paths';
import { createVmFixture } from '../test-utils/vm/create-vm-fixture';
import { readGroupRecord } from '../vm/backends/firecracker/group-record';
import { BOOT_KIND, BootParamsSchema } from '../vm/runtime/boot-params';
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

    stack.defer(() => rmSync(dataDir, { recursive: true, force: true }));

    const ctx = await createTestDatabase();

    const fixture = createVmFixture(dataDir, '');
    const groups = fixture.groups;
    const paths = fixture.paths;
    const vmm = { pid: 70, startTicks: 31 };

    const driver = fixture.createDriver({
      listVms: () => [
        { pid: vmm.pid, apiSocket: paths.apiSocket, owner: { uid: null, cgroup: '/imps/reed' } },
      ],
      readVmStartTicks: () => vmm.startTicks,
    });

    mkdirSync(paths.runDir, { recursive: true });

    const readings = createMemoryReadings({
      db: ctx.db,
      dataDir,
      groups,
      host: buildStubHostResources({
        readVmRam: (handle) => {
          const process = groups.readSighting(handle.vmId) ?? groups.read(handle.vmId)?.vmm;

          const measured =
            process?.startTicks === vmm.startTicks ? { ramMib: 300, hugetlbMib: 0 } : null;

          return Promise.resolve(measured);
        },
      }),
      vms: {
        listMemoryVMs: driver.listMemoryVMs,
        probeDiskFree: (id) =>
          driver
            .scan(true)
            .processes.every((vm) => id !== paths.impId || vm.apiSocket !== paths.apiSocket),
        hotplug: null,
      },
      findImpHandle: () => null,
      getPoolChargeMib: (imp) => imp.maxMemoryMib,
    });

    return { ...ctx, groups, paths, vmm, readings };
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
