import { expect, onTestFinished, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readOperationsOfKind } from '@impz/durable';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { buildStubVmm } from '@impz/testing/stand-in/vm/build-stub-vmm';
import invariant from 'tiny-invariant';
import { createRamGovernor } from '../core/host-memory/ram-governor';
import { createLinuxHostDriver } from '../drivers/host/create-linux-host-driver';
import { readImpById } from '../platform/db/list-imps';
import { CAPTURE_KIND } from '../platform/db/read-open-captures';
import { REMOVE_KIND } from '../platform/db/read-open-removals';
import { readStartTicks } from '../platform/process/read-stat-fields';
import { createStubGovernedHost } from '../test-utils/imp-ops/create-stub-governed-host';
import { createTestDatabase } from '../test-utils/platform/create-test-database';
import { seedImpFact } from '../test-utils/platform/seed-imp-fact';
import { seedOperation } from '../test-utils/platform/seed-operation';
import { seedRunningImp } from '../test-utils/platform/seed-running-imp';
import { seedSleepingImp } from '../test-utils/platform/seed-sleeping-imp';
import { buildMockHostIdentity } from '../test-utils/vm/build-mock-host-identity';
import { buildTestVmPaths } from '../test-utils/vm/build-test-vm-paths';
import { createVmFixture } from '../test-utils/vm/create-vm-fixture';
import { createCpuCgroups } from '../vm/backends/firecracker/cpu-cgroups';
import { readGroupRecord, writeGroupRecord } from '../vm/backends/firecracker/group-record';
import { listFirecrackers } from '../vm/backends/firecracker/start-firecracker';
import { writeRegularFile } from '../vm/files/write-regular-file';
import { buildFirecrackerHandle } from '../vm/imps-contract/vm-handle';
import { BOOT_KIND, BootParamsSchema } from '../vm/runtime/boot-params';
import { createVmExitProbe } from '../vm/runtime/create-vm-exit-probe';
import { SLEEP_KIND } from '../vm/runtime/sleep-params';
import { TEMPLATE_RESTORE_KIND, WAKE_KIND, WakeParamsSchema } from '../vm/runtime/wake-params';
import { writeVmIdentity } from '../vm/sleep/vm-identity';
import { buildImpPaths, buildTemplateWorkDirectory } from '../vm/storage/build-imp-paths';
import { BUILD_JAIL_ID } from '../vm/storage/constants';
import { buildVmPaths } from '../vm/storage/vm-paths';
import { writeTemplateBuildIntent } from '../vm/templates/list-template-work';
import type { PriorityRam } from '../vm/vm-config';
import { createMemoryReadings } from './create-memory-readings';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const startImpd = async (vmm?: ReturnType<typeof buildStubVmm>) => {
    const ctx = await startTestImpd(stack, {
      env: { IMP_BOOT_TEMPLATES: 'true', IMP_GUEST_NETNS: 'true' },
      ...(vmm !== undefined && { vmm }),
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

    const scan: { beforeStartTicks?: () => void; afterList?: () => void; after?: () => void } = {};

    const driver = fixture.createDriver({
      listVms: (strict) => {
        const found = listFirecrackers(procRoot, strict);

        scan.afterList?.();

        return found;
      },
      readVmStartTicks: (pid, strict) => {
        scan.beforeStartTicks?.();

        return readStartTicks(pid, procRoot, strict);
      },
    });

    const cgroups = createCpuCgroups({ root: join(dataDir, 'cgroups') });

    const probeGone = createVmExitProbe({
      scan: driver.scan,
      groups,
      cgroups,
      readStartTicks: (pid, strict) => readStartTicks(pid, procRoot, strict),
    });

    const host = createLinuxHostDriver({
      dataDir,
      groups,
      procRoot,
      sysRoot: join(dataDir, 'sys'),
      cgroups,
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
        probeVmGone: (impID, vmID) => probeGone(vmID, impID, paths.apiSocket),
        hotplug: null,
        templates: {
          create: () => Promise.reject(new Error('this test does not create templates')),
          probeBuildGone: (vmID, socket, processes) =>
            probeGone(vmID, BUILD_JAIL_ID, socket, processes),
        },
      },
      findImpHandle: (imp) => (imp.vmId === null ? null : buildFirecrackerHandle(imp.vmId)),
      getPoolChargeMib: (imp) => imp.maxMemoryMib,
    });

    const governed = createStubGovernedHost({ budgetMib: 8192, ids: [], awake: [] });

    const createGovernor = (priority: PriorityRam | null) =>
      createRamGovernor({ ...governed.deps, ...readings, host: host.resources, priority });

    const governor = createGovernor(null);

    return {
      ...ctx,
      groups,
      paths,
      vmm,
      readings,
      governor,
      createGovernor,
      scan,
      writeProcess,
      dataDir,
      procRoot,
    };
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
    ctx.admit.mock.calls
      .map(([request]) => request)
      .filter((request) => request.id === made.id)
      .map((request) => request.vmId),
  ).toStrictEqual([failed.vmId, next.vmId]);

  expect(next.vmId).not.toBe(failed.vmId);
  expect(ids).toStrictEqual({ row: next.vmId, group: next.vmId, measured: next.vmId });
});

test('it reacquires a template start at its maximum with no group record', async () => {
  const ctx = await setupTest().createInventory();

  const work = buildTemplateWorkDirectory(ctx.dataDir, 'cut-build');

  rmSync(join(ctx.procRoot, String(ctx.vmm.pid)), { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  writeTemplateBuildIntent(work, { vmID: 'v_template', memoryMib: 1024, poolMib: 1024 });

  ctx.writeProcess({
    pid: 72,
    startTicks: 42,
    executable: 'firecracker',
    ramMib: 160,
    apiSocket: join(work, 'run', 'api.sock'),
  });

  const inventory = await ctx.readings.readInventory();

  expect(inventory).toStrictEqual([
    {
      vmID: 'v_template',
      imp: null,
      ramMib: 1024,
      isSurvivor: true,
      pages: 'huge',
      wholeMib: 1024,
      cappedMib: null,
    },
  ]);
});

test('it inventories a live template with no stored memory bound', async () => {
  const ctx = await setupTest().createInventory();

  rmSync(join(ctx.procRoot, String(ctx.vmm.pid)), { recursive: true });

  const work = buildTemplateWorkDirectory(ctx.dataDir, 'old-build');
  const apiSocket = buildVmPaths(work).apiSocket;

  ctx.writeProcess({
    pid: 72,
    startTicks: 42,
    executable: 'firecracker',
    ramMib: 160,
    apiSocket,
  });

  const found = await ctx.readings.readInventory();

  expect(found).toStrictEqual([
    {
      vmID: 'process:null:72:42',
      imp: null,
      pages: 'unknown',
      ramMib: 160,
      heldMib: 0,
      isSurvivor: true,
      legacyTemplateSocket: apiSocket,
    },
  ]);
});

test('it keeps the same legacy charge when a PID-file launcher appears in the Firecracker census', async () => {
  const ctx = await setupTest().createInventory();

  rmSync(join(ctx.procRoot, String(ctx.vmm.pid)), { recursive: true });

  const work = buildTemplateWorkDirectory(ctx.dataDir, 'old-build');
  const paths = buildVmPaths(work);
  const process = { pid: 72, startTicks: 42, ramMib: 160, apiSocket: paths.apiSocket };

  mkdirSync(paths.runDir, { recursive: true });
  writeRegularFile(paths.pidFile, '72\n');

  ctx.writeProcess({ ...process, executable: 'sh' });

  const hidden = await ctx.readings.readInventory();

  ctx.writeProcess({ ...process, executable: 'firecracker' });

  const visible = await ctx.readings.readInventory();

  expect({
    hidden: hidden.map((vm) => ({ vmID: vm.vmID, ramMib: vm.ramMib })),
    visible: visible.map((vm) => ({ vmID: vm.vmID, ramMib: vm.ramMib })),
  }).toStrictEqual({
    hidden: [{ vmID: 'legacy-template:.build-old-build', ramMib: 0 }],
    visible: [{ vmID: 'legacy-template:.build-old-build', ramMib: 160 }],
  });
});

test.each(['firecracker', 'sh'])(
  'it releases a PID-only legacy hold after observing exec and PID reuse, with %s in the first census',
  async (firstExecutable) => {
    const ctx = await setupTest().createInventory();

    rmSync(join(ctx.procRoot, String(ctx.vmm.pid)), { recursive: true });

    const paths = buildVmPaths(buildTemplateWorkDirectory(ctx.dataDir, 'old-build'));
    const process = { pid: 72, startTicks: 42, ramMib: 160, apiSocket: paths.apiSocket };

    mkdirSync(paths.runDir, { recursive: true });
    writeRegularFile(paths.pidFile, '72\n');

    ctx.writeProcess({ ...process, executable: firstExecutable });

    const host = createStubGovernedHost({ budgetMib: 1024, ids: [], awake: [] });

    const governor = createRamGovernor({
      ...host.deps,
      probeTemplateGone: ctx.readings.probeTemplateGone,
    });

    const inventory = await ctx.readings.readInventory();

    const [legacy] = inventory;

    invariant(legacy?.pages === 'unknown');

    governor.rebuild(inventory);

    const request = { id: 'fern', vmId: 'v_fern', name: 'fern', reserveMib: 512, memoryMib: 512 };

    await expect(governor.admit(request)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

    ctx.writeProcess({ ...process, executable: 'firecracker' });

    await expect(governor.admit(request)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

    ctx.writeProcess({ ...process, executable: 'sh', startTicks: 43, apiSocket: '/other.sock' });

    await governor.admit(request);

    const usage = await governor.readUsage();

    const canReap = ctx.readings.probeTemplateGone(legacy.vmID, paths.apiSocket);

    expect({ usage, canReap }).toMatchObject({
      usage: { usedMib: 0, reservedMib: 512 },
      canReap: true,
    });
  },
);

test('it preserves the observed template start time if the PID is reused after the census', async () => {
  const ctx = await setupTest().createInventory();

  rmSync(join(ctx.procRoot, String(ctx.vmm.pid)), { recursive: true });

  const paths = {
    ...buildImpPaths(ctx.dataDir, BUILD_JAIL_ID),
    ...buildVmPaths(buildTemplateWorkDirectory(ctx.dataDir, 'during-census')),
  };

  const process = { pid: 72, startTicks: 42, ramMib: 160, apiSocket: paths.apiSocket };

  mkdirSync(paths.runDir, { recursive: true });
  writeRegularFile(paths.pidFile, '72\n');

  ctx.writeProcess({ ...process, executable: 'firecracker' });

  ctx.scan.after = () => {
    ctx.writeProcess({ ...process, executable: 'sh', startTicks: 43, apiSocket: '/other.sock' });
  };

  const inventory = await ctx.readings.readInventory();

  const recorded = readGroupRecord(paths)?.vmm ?? null;

  expect({ inventory, recorded }).toStrictEqual({
    inventory: [],
    recorded: { pid: 72, startTicks: 42 },
  });
});

test.each<{
  readonly moment: string;
  readonly scheduleReuse: (
    scan: Awaited<ReturnType<ReturnType<typeof setupTest>['createInventory']>>['scan'],
    reusePID: () => void,
  ) => void;
}>([
  {
    moment: 'before reading start time',
    scheduleReuse: (scan, reusePID) => {
      scan.beforeStartTicks = () => {
        delete scan.beforeStartTicks;
        reusePID();
      };
    },
  },
  {
    moment: 'after rechecking the socket',
    scheduleReuse: (scan, reusePID) => {
      scan.afterList = () => {
        scan.afterList = () => {
          delete scan.afterList;
          reusePID();
        };
      };
    },
  },
])('it keeps only the PID-file evidence when a template PID is reused $moment', async (row) => {
  const ctx = await setupTest().createInventory();

  rmSync(join(ctx.procRoot, String(ctx.vmm.pid)), { recursive: true });

  const paths = {
    ...buildImpPaths(ctx.dataDir, BUILD_JAIL_ID),
    ...buildVmPaths(buildTemplateWorkDirectory(ctx.dataDir, 'reused-during-census')),
  };

  const builder = { pid: 72, startTicks: 42, ramMib: 160, apiSocket: paths.apiSocket };

  mkdirSync(paths.runDir, { recursive: true });
  writeRegularFile(paths.pidFile, '72\n');

  ctx.writeProcess({ ...builder, executable: 'firecracker' });

  row.scheduleReuse(ctx.scan, () => {
    ctx.writeProcess({
      ...builder,
      executable: 'firecracker',
      startTicks: 43,
      apiSocket: '/other.sock',
    });
  });

  const inventory = await ctx.readings.readInventory();

  const recorded = readGroupRecord(paths);
  const staleSighting = ctx.groups.readSighting('process:null:72:43');

  expect({ inventory, recorded, staleSighting }).toStrictEqual({
    inventory: [
      {
        vmID: 'legacy-template:.build-reused-during-census',
        imp: null,
        ramMib: 0,
        heldMib: 0,
        isSurvivor: true,
        pages: 'unknown',
        legacyTemplateSocket: paths.apiSocket,
        legacyTemplateProcesses: [{ pid: 72, startTicks: 0 }],
      },
    ],
    recorded: null,
    staleSighting: undefined,
  });
});

test.each(['groupFile', 'pidFile'] as const)(
  'it retains legacy work with an unreadable %s until exit can be checked',
  async (unreadable) => {
    const ctx = await setupTest().startImpd();

    const work = buildTemplateWorkDirectory(ctx.dataDir, 'unreadable-build');
    const paths = buildVmPaths(work);
    const pid = ctx.fake.spawnOrphan();

    mkdirSync(paths[unreadable], { recursive: true });

    const restarted = await ctx.restartImpd();

    const governor = restarted.governed.governor;

    const inventory = await restarted.governed.readVmInventory();

    const request = { id: 'fern', vmId: 'v_fern', name: 'fern', reserveMib: 512, memoryMib: 512 };

    expect({ kept: existsSync(work), pending: inventory.map((vm) => vm.pages) }).toStrictEqual({
      kept: true,
      pending: ['unknown'],
    });

    await expect(governor.admit(request)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

    rmSync(paths[unreadable], { recursive: true });
    writeRegularFile(paths.pidFile, `${String(pid)}\n`);

    await expect(governor.admit(request)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

    ctx.fake.alive.delete(pid);

    await governor.admit(request);

    const usage = await governor.readUsage();

    expect(usage).toMatchObject({ usedMib: 0, reservedMib: 512 });
  },
);

test('it restarts with a legacy template and holds new memory until the builder exits', async () => {
  const ctx = await setupTest().startImpd();

  await ctx.create('elm');

  const work = buildTemplateWorkDirectory(ctx.dataDir, 'old-build');
  const paths = { ...buildImpPaths(ctx.dataDir, 'old-build'), ...buildVmPaths(work) };

  mkdirSync(paths.runDir, { recursive: true });

  const pid = ctx.fake.spawnOrphan({ paths, pidFile: false });

  const restarted = await ctx.restartImpd();

  const governor = restarted.governed.governor;
  const request = { id: 'fern', vmId: 'v_fern', name: 'fern', reserveMib: 512, memoryMib: 512 };

  const usage = await governor.readUsage();

  const before = {
    usedMib: usage.usedMib,
    builderAlive: ctx.fake.alive.has(pid),
    hasWork: existsSync(work),
  };

  await expect(governor.admit(request)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

  const held = await governor.readUsage();

  ctx.fake.alive.delete(pid);

  await governor.admit(request);

  const released = await governor.readUsage();

  expect({ before, held: held.usedMib, reserved: held.reservedMib, released }).toStrictEqual({
    before: { usedMib: 300, builderAlive: true, hasWork: true },
    held: 300,
    reserved: 0,
    released: { usedMib: 300, reservedMib: 512, headroomMib: 0, priorityKeptMib: 0 },
  });
});

test('it reacquires a stored template bound before startup sweeps and reaps it when templates are off', async () => {
  const ctx = await setupTest().startImpd();

  const work = buildTemplateWorkDirectory(ctx.dataDir, 'cut-build');
  const paths = { ...buildImpPaths(ctx.dataDir, BUILD_JAIL_ID), ...buildVmPaths(work) };

  mkdirSync(paths.runDir, { recursive: true });
  writeTemplateBuildIntent(work, { vmID: 'v_cut', memoryMib: 1024, poolMib: 0 });

  const pid = ctx.fake.spawnOrphan({ paths, pidFile: false, vmId: 'v_cut' });
  const restartOptions = { env: { IMP_BOOT_TEMPLATES: 'false' } };

  const restarted = await ctx.restartImpd(undefined, restartOptions);
  const usage = await restarted.governed.governor.readUsage();

  const kept = existsSync(work);

  ctx.fake.alive.delete(pid);

  const next = await ctx.restartImpd(undefined, restartOptions);
  const after = await next.governed.governor.readUsage();

  expect({
    kept,
    usedMib: usage.usedMib,
    workExists: existsSync(work),
    afterMib: after.usedMib,
  }).toStrictEqual({ kept: true, usedMib: 1024, workExists: false, afterMib: 0 });
});

test.each<{
  readonly evidence: string;
  readonly writeEvidence: (
    builder: Readonly<{
      paths: Parameters<typeof writeGroupRecord>[0] & { readonly pidFile: string };
      group: Parameters<typeof writeGroupRecord>[1];
      pid: number;
      exitedPID: number;
    }>,
  ) => void;
}>([
  {
    evidence: 'group and PID file',
    writeEvidence: (builder) => {
      writeGroupRecord(builder.paths, builder.group);
      writeRegularFile(builder.paths.pidFile, `${String(builder.pid)}\n`);
    },
  },
  {
    evidence: 'group only',
    writeEvidence: (builder) => {
      writeGroupRecord(builder.paths, builder.group);
    },
  },
  {
    evidence: 'PID file only',
    writeEvidence: (builder) => {
      writeRegularFile(builder.paths.pidFile, `${String(builder.pid)}\n`);
    },
  },
  {
    evidence: 'PID file beside an exited group PID',
    writeEvidence: (builder) => {
      const vmm = { pid: builder.exitedPID, startTicks: builder.exitedPID };

      writeGroupRecord(builder.paths, { ...builder.group, vmm });
      writeRegularFile(builder.paths.pidFile, `${String(builder.pid)}\n`);
    },
  },
])('it keeps a pre-exec legacy builder with its PID in the $evidence', async (row) => {
  const ctx = await setupTest().startImpd();
  const peer = await ctx.create('elm');

  const work = buildTemplateWorkDirectory(ctx.dataDir, 'cut-before-exec');
  const paths = { ...buildImpPaths(ctx.dataDir, BUILD_JAIL_ID), ...buildVmPaths(work) };
  const exitedPID = ctx.fake.spawnOrphan();
  const pid = ctx.fake.spawnOrphan();

  ctx.fake.alive.delete(exitedPID);

  mkdirSync(paths.runDir, { recursive: true });

  row.writeEvidence({
    paths,
    group: {
      impId: BUILD_JAIL_ID,
      vmId: 'v_legacy',
      vmm: { pid, startTicks: pid },
      pageHandler: null,
      jailer: null,
      jailUid: null,
      apiSocket: paths.apiSocket,
    },
    pid,
    exitedPID,
  });

  const restarted = await ctx.restartImpd();

  const governor = restarted.governed.governor;

  const inventory = await restarted.governed.readVmInventory();
  const existing = await readImpById(ctx.db, peer.id);

  const request = { id: 'fern', vmId: 'v_fern', name: 'fern', reserveMib: 512, memoryMib: 512 };

  expect({
    builderAlive: ctx.fake.alive.has(pid),
    hasWork: existsSync(work),
    peerState: existing?.state,
    heldTemplates: inventory.filter((vm) => vm.pages === 'unknown').length,
  }).toStrictEqual({ builderAlive: true, hasWork: true, peerState: 'running', heldTemplates: 1 });

  await expect(governor.admit(request)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

  ctx.fake.spawnOrphan({ paths: buildTestVmPaths(ctx.dataDir, peer.id), pidFile: false });
  ctx.fake.alive.delete(pid);

  await governor.admit(request);

  const usage = await governor.readUsage();

  expect(usage.reservedMib).toBe(512);
});

test('it removes legacy work when the recorded PID was reused outside the build', async () => {
  const ctx = await setupTest().startImpd();

  const work = buildTemplateWorkDirectory(ctx.dataDir, 'exited-build');
  const paths = { ...buildImpPaths(ctx.dataDir, BUILD_JAIL_ID), ...buildVmPaths(work) };
  const pid = ctx.fake.spawnOrphan();

  mkdirSync(paths.runDir, { recursive: true });

  writeGroupRecord(paths, {
    impId: BUILD_JAIL_ID,
    vmId: 'v_exited',
    vmm: { pid, startTicks: pid - 1 },
    pageHandler: null,
    jailer: null,
    jailUid: null,
    apiSocket: paths.apiSocket,
  });

  writeRegularFile(paths.pidFile, `${String(pid)}\n`);

  const restarted = await ctx.restartImpd();
  const inventory = await restarted.governed.readVmInventory();

  expect({
    inventory,
    hasWork: existsSync(work),
    reusedPIDStillAlive: ctx.fake.alive.has(pid),
  }).toStrictEqual({ inventory: [], hasWork: false, reusedPIDStillAlive: true });
});

test('it retains the observed legacy identity when impd restarts before reaping the build', async () => {
  const vmm = buildStubVmm();
  const reuse: { pid: number | null; startTicks: number } = { pid: null, startTicks: 0 };
  const startGeneration = vmm.startGeneration;

  const generations = spyOn(vmm, 'startGeneration').mockImplementation(() => {
    const runner = startGeneration();
    const readStart = runner.readVmStartTicks;

    spyOn(runner, 'readVmStartTicks').mockImplementation((pid, strict) =>
      pid === reuse.pid ? reuse.startTicks : readStart(pid, strict),
    );

    return runner;
  });

  onTestFinished(() => {
    generations.mockRestore();
  });

  const ctx = await setupTest().startImpd(vmm);

  const work = buildTemplateWorkDirectory(ctx.dataDir, 'legacy-restart');
  const paths = { ...buildImpPaths(ctx.dataDir, BUILD_JAIL_ID), ...buildVmPaths(work) };
  const pid = ctx.fake.spawnOrphan({ paths, pidFile: false });

  mkdirSync(paths.runDir, { recursive: true });
  writeRegularFile(paths.pidFile, `${String(pid)}\n`);

  const observing = await ctx.restartImpd();

  const templates = observing.imps.bootTemplates;

  invariant(templates);

  await templates.removeStale();

  const retainedWhileLive = existsSync(work);
  const recorded = readGroupRecord(paths)?.vmm ?? null;
  const request = { id: 'fern', vmId: 'v_fern', name: 'fern', reserveMib: 512, memoryMib: 512 };

  await expect(observing.governed.governor.admit(request)).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
  });

  ctx.fake.alive.delete(pid);

  reuse.pid = pid;
  reuse.startTicks = pid + 1;

  await observing.governed.governor.admit(request);

  const leftForRestart = existsSync(work);

  const recovered = await ctx.restartImpd();
  const inventory = await recovered.governed.readVmInventory();

  expect({
    retainedWhileLive,
    recorded,
    leftForRestart,
    remainsAfterRestart: existsSync(work),
    inventory,
  }).toStrictEqual({
    retainedWhileLive: true,
    recorded: { pid, startTicks: pid },
    leftForRestart: true,
    remainsAfterRestart: false,
    inventory: [],
  });

  await recovered.governed.governor.admit(request);

  // No identity survives the removal of its work directory into a later build.
  mkdirSync(paths.runDir, { recursive: true });
  writeRegularFile(paths.pidFile, `${String(pid)}\n`);

  ctx.fake.alive.add(pid);

  const runtime = recovered.governed.vms.templates;

  invariant(runtime);

  const laterGone = runtime.probeBuildGone(
    'legacy-template:.build-legacy-restart',
    paths.apiSocket,
    [
      { pid, startTicks: pid },
      { pid, startTicks: 0 },
    ],
  );

  const later = await recovered.governed.readVmInventory();

  const current = readGroupRecord(paths)?.vmm ?? null;

  expect({
    laterGone,
    builds: later.map((vm) => vm.pages),
    current,
  }).toStrictEqual({
    laterGone: false,
    builds: ['unknown'],
    current: { pid, startTicks: pid + 1 },
  });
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

test('it counts a removal process once in host usage when its group record is lost', async () => {
  const ctx = await setupTest().createInventory();
  const imp = await seedRunningImp(ctx, { id: 'reed', memoryMib: 512, maxMemoryMib: 1024 });

  await seedOperation(ctx.db, {
    kind: REMOVE_KIND,
    params: { vmIds: ['v_active'] },
    targetId: imp.id,
    state: 'queued',
    nowMs: 1000,
  });

  const inventory = await ctx.readings.readInventory();

  ctx.governor.rebuild(inventory);

  const usage = await ctx.governor.readUsage();

  expect(usage.usedMib).toBe(300);
});

test('it counts the process of a running imp once in host usage when its group record is lost', async () => {
  const ctx = await setupTest().createInventory();

  await seedRunningImp(ctx, { id: 'reed', memoryMib: 512, maxMemoryMib: 1024 });

  const inventory = await ctx.readings.readInventory();

  ctx.governor.rebuild(inventory);

  const usage = await ctx.governor.readUsage();

  expect(usage.usedMib).toBe(300);
});

test.each([
  { case: 'a record with no PID', vmm: null },
  { case: 'a mismatched start time', vmm: { pid: 70, startTicks: 30 } },
  { case: 'a stopped record', vmm: { pid: 70, startTicks: 31 }, stopped: true },
])('it counts one removal process once in host usage with $case', async (row) => {
  const ctx = await setupTest().createInventory();
  const imp = await seedRunningImp(ctx, { id: 'reed', memoryMib: 512, maxMemoryMib: 1024 });

  ctx.groups.write(ctx.paths, {
    impId: imp.id,
    vmId: 'v_active',
    jailUid: null,
    vmm: row.vmm,
    jailer: null,
    pageHandler: null,
    apiSocket: ctx.paths.apiSocket,
    stopped: row.stopped,
  });

  await seedOperation(ctx.db, {
    kind: REMOVE_KIND,
    params: { vmIds: ['v_active'] },
    targetId: imp.id,
    state: 'queued',
    nowMs: 1000,
  });

  const inventory = await ctx.readings.readInventory();

  ctx.governor.rebuild(inventory);

  const usage = await ctx.governor.readUsage();

  expect(usage.usedMib).toBe(300);
});

test('it counts a recorded removal process and a second process on its socket separately', async () => {
  const ctx = await setupTest().createInventory();
  const imp = await seedRunningImp(ctx, { id: 'reed', memoryMib: 512, maxMemoryMib: 1024 });

  const recorded = { pid: 72, startTicks: 41 };

  ctx.writeProcess({ ...recorded, executable: 'firecracker', ramMib: 200 });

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

  const inventory = await ctx.readings.readInventory();

  ctx.governor.rebuild(inventory);

  const usage = await ctx.governor.readUsage();

  expect(usage.usedMib).toBe(500);
});

test.each([
  { kind: SLEEP_KIND, params: { vmId: 'v_active', impId: 'reed' } },
  {
    kind: CAPTURE_KIND,
    params: {
      memory: {
        vmId: 'v_active',
        impId: 'reed',
        slot: 1,
        cpu: { limit: null, weight: 100 },
        memoryMib: 512,
        jailUid: null,
        base: null,
        pluggedMib: null,
        trigger: 'memory fork',
        meta: {},
      },
    },
  },
])('it counts a VM at 1024 MiB in host usage while its $kind is being undone', async (work) => {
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
    ...work,
    targetId: imp.id,
    state: 'undoing',
    nowMs: 1000,
  });

  const inventory = await ctx.readings.readInventory();

  ctx.governor.rebuild(inventory);

  const usage = await ctx.governor.readUsage();

  expect(usage.usedMib).toBe(1024);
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
    {
      vmID: 'v_active',
      imp,
      ramMib: 1024,
      isSurvivor: true,
      pages: 'huge',
      wholeMib: 1024,
      cappedMib: null,
    },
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
  { kind: SLEEP_KIND, params: { vmId: 'v_active', impId: 'reed' } },
  {
    kind: CAPTURE_KIND,
    params: {
      memory: {
        vmId: 'v_active',
        impId: 'reed',
        slot: 1,
        cpu: { limit: null, weight: 100 },
        memoryMib: 512,
        jailUid: null,
        base: null,
        pluggedMib: null,
        trigger: 'memory fork',
        meta: {},
      },
    },
  },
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
    ...work,
    targetId: imp.id,
    state: 'undoing',
    nowMs: 1000,
  });

  const found = await ctx.readings.readInventory();

  expect(found).toStrictEqual([
    { vmID: 'v_active', imp, ramMib: 1024, isSurvivor: true, pages: 'host' },
  ]);
});

test('it leaves out an unowned VM that exits between the process scan and its reading', async () => {
  const ctx = await setupTest().createInventory();

  ctx.scan.after = () => {
    rmSync(join(ctx.procRoot, String(ctx.vmm.pid)), { recursive: true });
  };

  const found = await ctx.readings.readInventory();

  expect(found).toStrictEqual([]);
});

test('it refuses to count an unowned VM that runs on with unreadable RAM', async () => {
  const ctx = await setupTest().createInventory();

  rmSync(join(ctx.procRoot, String(ctx.vmm.pid)), { recursive: true });

  ctx.writeProcess({ ...ctx.vmm, executable: 'firecracker', ramMib: null });

  await expect(ctx.readings.readInventory()).rejects.toThrow('Cannot measure VM');
});

test('it keeps the imp that owns a recorded VM which no row or open work names', async () => {
  const ctx = await setupTest().createInventory();
  const imp = await seedRunningImp(ctx, { id: 'reed', memoryMib: 512, maxMemoryMib: 1024 });

  ctx.groups.write(ctx.paths, {
    impId: imp.id,
    vmId: 'v_child',
    jailUid: null,
    vmm: ctx.vmm,
    jailer: null,
    pageHandler: null,
    apiSocket: ctx.paths.apiSocket,
  });

  const inventory = await ctx.readings.readInventory();

  ctx.governor.rebuild(inventory);

  expect(ctx.governor.listChargedVMs(imp.id)).toStrictEqual(['v_child']);
});

test('it counts a recorded VM that the row does not name yet once, against the RAM kept for its priority imp', async () => {
  const ctx = await setupTest().createInventory();

  const imp = await seedRunningImp(ctx, {
    id: 'reed',
    name: 'chat-reed',
    memoryMib: 512,
    maxMemoryMib: 1024,
  });

  // An adoption wrote its new VM ID, and impd stopped before the row's commit.
  ctx.groups.write(ctx.paths, {
    impId: imp.id,
    vmId: 'v_adopted',
    jailUid: null,
    vmm: ctx.vmm,
    jailer: null,
    pageHandler: null,
    apiSocket: ctx.paths.apiSocket,
  });

  const governor = ctx.createGovernor({ mib: 400, patterns: ['chat-*'] });

  const inventory = await ctx.readings.readInventory();

  governor.rebuild(inventory);

  const usage = await governor.readUsage();

  expect(usage).toStrictEqual({
    usedMib: 300,
    reservedMib: 0,
    headroomMib: 0,
    priorityKeptMib: 100,
  });
});

test.each([
  {
    left: 'a launcher that has not reached Firecracker',
    work: 'queued' as const,
    processes: [{ pid: 72, startTicks: 41, executable: 'sh', ramMib: 5 }],
    charged: [{ vmID: 'v_wake', ramMib: 5 }],
  },
  {
    left: 'the page handler of a dead VM',
    work: 'undoing' as const,
    processes: [{ pid: 73, startTicks: 43, executable: 'uffd-handler', ramMib: 5 }],
    charged: [{ vmID: 'v_wake', ramMib: 1024 }],
  },
  { left: 'no process', work: 'undoing' as const, processes: [], charged: [] },
  {
    left: 'another program on the recorded PIDs',
    work: 'undoing' as const,
    processes: [
      { pid: 72, startTicks: 51, executable: 'unrelated', ramMib: 5 },
      { pid: 73, startTicks: 52, executable: 'unrelated', ramMib: 5 },
    ],
    charged: [],
  },
])('it charges only what still runs of a wake when a crash left $left', async (row) => {
  const ctx = await setupTest().createInventory();
  const imp = await seedSleepingImp(ctx, { id: 'reed', memoryMib: 512, maxMemoryMib: 1024 });

  rmSync(join(ctx.procRoot, String(ctx.vmm.pid)), { recursive: true });

  row.processes.forEach(ctx.writeProcess);

  ctx.groups.write(ctx.paths, {
    impId: imp.id,
    vmId: 'v_wake',
    jailUid: null,
    vmm: { pid: 72, startTicks: 41 },
    jailer: null,
    pageHandler: { pid: 73, startTicks: 43 },
    apiSocket: ctx.paths.apiSocket,
  });

  await seedOperation(ctx.db, {
    kind: WAKE_KIND,
    params: { vmId: 'v_wake', impId: imp.id, hugePages: '2M' },
    targetId: imp.id,
    state: row.work,
    nowMs: 1000,
  });

  const found = await ctx.readings.readInventory();

  const charged = found.map((vm) => ({ vmID: vm.vmID, ramMib: vm.ramMib }));

  expect(charged).toStrictEqual([...row.charged]);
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
    {
      vmID: 'v_adopted',
      imp,
      ramMib: 1024,
      isSurvivor: true,
      pages: 'huge',
      wholeMib: 1024,
      cappedMib: null,
    },
  ]);
});
