import { expect, onTestFinished, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { waitForOperation } from '@impz/client';
import { readOperationsOfKind } from '@impz/durable';
import { runCommand } from '@impz/process-bun';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { formatRunPrefix } from '@impz/testing/stand-in/platform/format-run-prefix';
import { readRunOwner } from '@impz/testing/stand-in/platform/read-run-owner';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection, toSettledResult } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { buildStubDiskTools } from '../../../test-utils/core/build-stub-disk-tools';
import { readBrokenInvariants } from '../../../test-utils/core/read-broken-invariants';
import { waitForOutcome } from '../../../test-utils/core/wait-for-outcome';
import { buildOperationKiller } from '../../../test-utils/platform/build-operation-killer';
import { buildOperationTrace } from '../../../test-utils/platform/build-operation-trace';
import { buildTransactionFailure } from '../../../test-utils/platform/build-transaction-failure';
import { createStubHostLoad } from '../../../test-utils/platform/create-stub-host-load';
import { readNextBootCause } from '../../../test-utils/platform/read-next-boot-cause';
import { seedImpIdentityResetPending } from '../../../test-utils/platform/seed-imp-identity-reset-pending';
import { seedOperationParams } from '../../../test-utils/platform/seed-operation-params';
import { buildStubCpuCgroups } from '../../../test-utils/vm/build-stub-cpu-cgroups';
import { readArtifactHolders } from '../../../test-utils/vm/read-artifact-holders';
import { readSleepMeta } from '../../../test-utils/vm/read-sleep-meta';
import { seedSleepMeta } from '../../../test-utils/vm/seed-sleep-meta';
import { buildTemplateKey } from '../../../vm/backends/firecracker/build-template-key';
import { readImpIds } from '../../../vm/storage/read-imp-ids';
import { buildFirecrackerHandle } from '../../drivers/vm/vm-handle';
import { RefusalError } from '../../errors/refusal-error';
import { readBootTemplates } from '../../files/artifacts/read-boot-templates';
import { buildMakingRoomRefusal } from '../../host-memory/build-making-room-refusal';
import { buildImpOverBudgetRefusal } from '../../host-memory/build-ram-budget-refusal';
import { listImps, readImpByName } from '../../rows/list-imps';
import { listSlotLeases } from '../leases/list-slot-leases';
import { TEMPLATE_RESTORE_KIND, WakeParamsSchema } from '../load/wake-params';

type Failure = ReturnType<typeof buildTransactionFailure>;

async function setupTest(
  config: Readonly<{
    isJailed?: boolean;
    setGuestMib?: (id: string, mib: number) => void;
    wrapDatabase?: NonNullable<Parameters<typeof startTestImpd>[1]>['wrapDatabase'];
  }> = {},
) {
  const stack = new AsyncDisposableStack();

  // In Bun, an arrow here keeps the test daemon reachable until the file ends.
  onTestFinished(stack.disposeAsync.bind(stack));

  const isJailed = config.isJailed ?? false;
  const cgroups = buildStubCpuCgroups();
  const disk = buildStubDiskTools();
  const growth = { fails: false, attempts: 0 };
  const prefix = formatRunPrefix(readRunOwner());
  const procRoot = mkdtempSync(join(tmpdir(), `${prefix}imp-cold-vm-proc-`));

  stack.defer(() => {
    rmSync(procRoot, { recursive: true, force: true });
  });

  const harness = await startTestImpd(stack, {
    procRoot,
    ...(isJailed && { cgroups: cgroups.cgroups }),
    env: {
      IMP_BOOT_TEMPLATES: 'true',
      IMP_GUEST_NETNS: 'true',
      IMP_JAILER: String(isJailed),
    },
    ...(config.wrapDatabase !== undefined && { wrapDatabase: config.wrapDatabase }),
    boundaries: {
      ...(config.setGuestMib !== undefined && {
        host: { memoryLimit: { setGuestMib: config.setGuestMib } },
      }),
      runCommand: (argv, options) => {
        if (growth.fails && argv[0] === 'truncate') {
          growth.attempts += 1;

          return Promise.reject(new Error('disk growth failed'));
        }

        return runCommand(argv, options);
      },
    },
    cloneDisk: disk.cloneDisk,
    growFilesystem: disk.growFilesystem,
  });

  const templates = harness.imps.bootTemplates;

  invariant(templates, 'IMP_BOOT_TEMPLATES is on, but impd has no templates');

  const readTemplateKeys = async (): Promise<string[]> => {
    const tagged = await readBootTemplates(harness.db);

    return tagged.map((template) => template.key);
  };

  const readTemplateFiles = async (key: string) => {
    const tagged = await readBootTemplates(harness.db);

    const template = tagged.find((found) => found.key === key);

    invariant(template, `no boot template is tagged ${key}`);

    return {
      vmstate: await harness.storage.openPart(template.artifact.storageKey, 'vmstate'),
      memFile: await harness.storage.openPart(template.artifact.storageKey, 'mem'),
    };
  };

  const readLease = async (name: string) => {
    const imp = await readImpByName(harness.db, name);

    invariant(imp, `no imp is named ${name}`);

    return harness.imps.guestNetwork.readImpLease(imp.id);
  };

  // the table that the namespace of the imp's lease holds now
  const readRuleset = async (name: string) => {
    const lease = await readLease(name);

    return lease?.attachment.kind === 'netns'
      ? harness.netnsRulesets.get(lease.attachment.netns)
      : undefined;
  };

  // an impd that holds a template for the shape, and builds no more
  const prepareShape = async () => {
    await harness.createTestImage('ubuntu');

    await createReadyImp(harness.client, { name: 'once', vcpus: 1, memoryMib: 256 });
    await createReadyImp(harness.client, { name: 'first', vcpus: 1, memoryMib: 256 });

    await templates.stop();
  };

  return Object.assign(harness, {
    templates,
    disk,
    growth,
    stack,
    procRoot,
    readTemplateKeys,
    readTemplateFiles,
    readLease,
    readRuleset,
    prepareShape,
  });
}

test('it boots the kernel for the first boot of a shape and builds no template', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'once', vcpus: 1, memoryMib: 256 });

  expect(ctx.fake.boots.map((boot) => boot.hostname)).toStrictEqual(['once']);
  expect(ctx.fake.templateBuilds).toBeEmpty();
});

test('it builds the template on the second boot of a shape, and the next restores it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'once', vcpus: 1, memoryMib: 256 });
  await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  await ctx.templates.stop();

  await createReadyImp(ctx.client, { name: 'second', vcpus: 1, memoryMib: 256 });

  const key = buildTemplateKey(ctx.readIdentity(), { vcpus: 1, memoryMib: 256 });

  const second = await readImpByName(ctx.db, 'second');

  expect(ctx.fake.templateBuilds).toStrictEqual([{ vcpus: 1, memoryMib: 256 }]);
  expect(ctx.fake.boots.map((boot) => boot.hostname)).toStrictEqual(['once', 'first']);

  const secondFiles = await ctx.readTemplateFiles(key);

  expect(ctx.fake.restores).toStrictEqual([
    {
      hostname: 'second',
      isIdentityReset: true,
      memFile: secondFiles.memFile,
    },
  ]);

  expect(second?.state).toBe('running');

  expect(ctx.logs).toSatisfyAny((line: string) =>
    line.startsWith(`INFO impd.imps imp=second restored boot template ${key.slice(0, 12)} as VM `),
  );
});

test('it logs the guest steps after the host steps of a restore', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'once', vcpus: 1, memoryMib: 256 });
  await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  await ctx.templates.stop();

  ctx.fake.setGuestBootSteps({ claim: 3, mount: 40, grow: 0, ready: 2 });

  await createReadyImp(ctx.client, { name: 'second', vcpus: 1, memoryMib: 256 });

  expect(ctx.logs).toSatisfyAny(
    (line: string) =>
      line.startsWith('INFO impd.imps imp=second restored boot template ') &&
      line.endsWith('; guest claim=3ms mount=40ms grow=0ms ready=2ms'),
  );
});

test('it logs the host stall that grew while a restore ran, after its guest steps', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'once', vcpus: 1, memoryMib: 256 });
  await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  await ctx.templates.stop();

  ctx.fake.setGuestBootSteps({ claim: 3, mount: 40 });

  createStubHostLoad(ctx.procRoot, {
    cpuStallUs: 2_000_000,
    ioStallUs: 500_000,
    memoryStallUs: 10_000,
    stealUs: 3_000_000,
    thpFaultAlloc: 10,
    thpFaultFallback: 0,
    compactStall: 1,
  });

  const restoring = ctx.fake.hold('restore');
  const second = createReadyImp(ctx.client, { name: 'second', vcpus: 1, memoryMib: 256 });

  await restoring.reached;

  createStubHostLoad(ctx.procRoot, {
    cpuStallUs: 2_412_000,
    ioStallUs: 504_000,
    memoryStallUs: 10_000,
    stealUs: 3_650_000,
    thpFaultAlloc: 10,
    thpFaultFallback: 0,
    compactStall: 1,
  });

  restoring.release();

  await second;

  expect(ctx.logs).toSatisfyAny(
    (line: string) =>
      line.startsWith('INFO impd.imps imp=second restored boot template ') &&
      line.endsWith(
        '; guest claim=3ms mount=40ms; host stall cpu=412ms io=4ms memory=0ms steal=650ms thp_fault_alloc=0 thp_fault_fallback=0 compact_stall=0',
      ),
  );
});

test('it logs the guest steps after the host steps of a kernel boot', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.setGuestBootSteps({ world: 9, mount: 35, ready: 1 });

  await createReadyImp(ctx.client, { name: 'once', vcpus: 1, memoryMib: 256 });

  expect(ctx.logs).toSatisfyAny(
    (line: string) =>
      line.startsWith('INFO impd.imps imp=once booted VM ') &&
      line.endsWith('; guest world=9ms mount=35ms ready=1ms'),
  );
});

test('it logs the host stall that grew while a kernel boot ran, after its guest steps', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.setGuestBootSteps({ world: 9, mount: 35 });

  createStubHostLoad(ctx.procRoot, {
    cpuStallUs: 800_000,
    ioStallUs: 120_000,
    memoryStallUs: 0,
    stealUs: 90_000,
    thpFaultAlloc: 100,
    thpFaultFallback: 0,
    compactStall: 1,
  });

  const booting = ctx.fake.hold('boot');
  const once = createReadyImp(ctx.client, { name: 'once', vcpus: 1, memoryMib: 256 });

  await booting.reached;

  createStubHostLoad(ctx.procRoot, {
    cpuStallUs: 803_000,
    ioStallUs: 1_330_000,
    memoryStallUs: 25_000,
    stealUs: 100_000,
    thpFaultAlloc: 160,
    thpFaultFallback: 2,
    compactStall: 3,
  });

  booting.release();

  await once;

  expect(ctx.logs).toSatisfyAny(
    (line: string) =>
      line.startsWith('INFO impd.imps imp=once booted VM ') &&
      line.endsWith(
        '; guest world=9ms mount=35ms; host stall cpu=3ms io=1210ms memory=25ms steal=10ms thp_fault_alloc=60 thp_fault_fallback=2 compact_stall=2',
      ),
  );
});

test('it leaves no broken record behind once a restored imp settles', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'once', vcpus: 1, memoryMib: 256 });
  await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  await ctx.templates.stop();

  const alive = ctx.fake.alive.size;
  const trace = buildOperationTrace(ctx.db);

  await createReadyImp(ctx.client, { name: 'second', vcpus: 1, memoryMib: 256 });

  await ctx.imps.waitForLifecycle();

  const completed = trace.read();

  const imp = await readImpByName(ctx.db, 'second');
  const lease = await ctx.readLease('second');

  expect({
    writes: completed.writes.length,
    rolledBack: completed.rolledBack,
    restores: ctx.fake.restores.map((restore) => restore.hostname),
    boots: ctx.fake.boots.map((boot) => boot.hostname),
    vms: ctx.fake.alive.size - alive,
    state: imp?.state,
    lease: lease?.state,
    broken: await readBrokenInvariants(ctx, false),
  }).toStrictEqual({
    writes: 18,
    rolledBack: [],
    restores: ['second'],
    boots: ['once', 'first'],
    vms: 1,
    state: 'running',
    lease: 'open',
    broken: [],
  });
});

test('it boots the kernel for an elastic imp even when its memory has a template', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  await createReadyImp(ctx.client, {
    name: 'elastic',
    vcpus: 1,
    memoryMib: 256,
    maxMemoryMib: 1024,
  });

  await createReadyImp(ctx.client, { name: 'plain', vcpus: 1, memoryMib: 256 });

  expect(ctx.fake.boots.map((boot) => boot.hostname)).toStrictEqual(['first', 'elastic']);
  expect(ctx.fake.restores.map((restore) => restore.hostname)).toStrictEqual(['plain']);
  expect(ctx.fake.templateBuilds).toStrictEqual([{ vcpus: 1, memoryMib: 256 }]);
});

test('it removes a template whose restore fails in it, and boots the kernel', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  ctx.fake.queue('restore', 'fail');

  const second = await createReadyImp(ctx.client, { name: 'second', vcpus: 1, memoryMib: 256 });

  const key = buildTemplateKey(ctx.readIdentity(), { vcpus: 1, memoryMib: 256 });

  expect(second.state).toBe('running');
  expect(ctx.fake.boots.map((boot) => boot.hostname)).toStrictEqual(['first', 'second']);

  expect(ctx.logs).toSatisfyAny(
    (line: string) =>
      line.includes('failed, booting the kernel') && line.includes(key.slice(0, 12)),
  );

  const keys = await ctx.readTemplateKeys();

  expect(keys).not.toContain(key);
});

test('it removes the imp of a create whose kernel replacement grant runs out of time to make room', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  ctx.fake.queue('restore', 'fail');

  const admit = ctx.governor.admit;
  const grants: string[] = [];

  const admission = spyOn(ctx.governor, 'admit').mockImplementation((request) => {
    grants.push(request.vmId);

    return grants.length === 1
      ? admit(request)
      : Promise.reject(new RefusalError(buildMakingRoomRefusal('second')));
  });

  onTestFinished(() => {
    admission.mockRestore();
  });

  await expect(
    createReadyImp(ctx.client, { name: 'second', vcpus: 1, memoryMib: 256 }),
  ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

  const imp = await readImpByName(ctx.db, 'second');

  expect({ grants: grants.length, imp }).toStrictEqual({ grants: 2, imp: undefined });
});

test('it leaves the claiming lease shut when the kernel replacement grant is refused', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', vcpus: 1, memoryMib: 256 });

  await ctx.client.imps.stop({ name: 'dev' });
  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  ctx.fake.queue('restore', 'fail');

  const admit = ctx.governor.admit;
  const grants: string[] = [];

  const admission = spyOn(ctx.governor, 'admit').mockImplementation((request) => {
    grants.push(request.vmId);

    return grants.length === 1
      ? admit(request)
      : Promise.reject(
          new RefusalError(
            buildImpOverBudgetRefusal('ordinary', {
              budgetMib: 128,
              usedMib: 0,
              requestedMib: 256,
            }),
          ),
        );
  });

  onTestFinished(() => {
    admission.mockRestore();
  });

  await expect(ctx.client.imps.start({ name: 'dev' })).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
  });

  const lease = await ctx.readLease('dev');

  expect({
    lease: lease?.state,
    ruleset: await ctx.readRuleset('dev'),
    boots: ctx.fake.boots.map((boot) => boot.hostname),
    grants: new Set(grants).size,
  }).toStrictEqual({
    lease: 'claiming',
    ruleset: 'claiming',
    boots: ['dev'],
    grants: 2,
  });
});

test('it gives back the grant of a kernel replacement whose boot fails before its launch', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', vcpus: 1, memoryMib: 256 });

  await ctx.client.imps.stop({ name: 'dev' });
  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  ctx.fake.queue('restore', 'fail');

  const boot = spyOn(ctx.boots, 'bootVM').mockRejectedValue(
    new Error('kernel boot refused before launch'),
  );

  onTestFinished(() => {
    boot.mockRestore();
  });

  await expect(ctx.client.imps.start({ name: 'dev' })).rejects.toThrow('Internal server error');

  const imp = await readImpByName(ctx.db, 'dev');
  const usage = await ctx.governor.readUsage();

  expect({
    state: imp?.state,
    vmID: imp?.vmId,
    usedMib: usage.usedMib,
    reservedMib: usage.reservedMib,
  }).toStrictEqual({ state: 'error', vmID: null, usedMib: 0, reservedMib: 0 });
});

test('it gives back the replacement grant when changing the claiming lease fails', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', vcpus: 1, memoryMib: 256 });

  await ctx.client.imps.stop({ name: 'dev' });
  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  ctx.fake.queue('restore', 'fail');

  const releaseSlot = spyOn(ctx.imps.guestNetwork, 'releaseSlot').mockRejectedValue(
    new Error('cannot replace the claiming lease'),
  );

  const admit = spyOn(ctx.governor, 'admit');

  onTestFinished(() => {
    releaseSlot.mockRestore();
    admit.mockRestore();
  });

  await expect(ctx.client.imps.start({ name: 'dev' })).rejects.toThrow('Internal server error');

  const usage = await ctx.governor.readUsage();

  expect({
    admissions: admit.mock.calls.length,
    reservedMib: usage.reservedMib,
    boots: ctx.fake.boots.map((boot) => boot.hostname),
  }).toStrictEqual({ admissions: 2, reservedMib: 0, boots: ['dev'] });
});

test('it keeps the running kernel VM charged when recording the running fact after a template fallback fails', async () => {
  const failure = buildTransactionFailure();

  const ctx = await setupTest({ wrapDatabase: failure.wrap });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'second', vcpus: 1, memoryMib: 512 });

  await ctx.client.imps.stop({ name: 'second', force: true });
  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 512 });

  const priorRestores = ctx.fake.restorePlans.length;

  ctx.fake.queue('restore', 'fail');

  const boot = ctx.boots.bootVM;
  let kernelVMID: string | undefined;

  spyOn(ctx.boots, 'bootVM').mockImplementation(async (plan, lease) => {
    const vm = await boot(plan, lease);

    kernelVMID = vm.handle.vmId;

    failure.arm();

    return vm;
  });

  await expect(ctx.client.imps.start({ name: 'second' })).rejects.toThrow('Internal server error');

  invariant(kernelVMID !== undefined);

  ctx.advance(120_000);

  const imp = await readImpByName(ctx.db, 'second');
  const usage = await ctx.governor.readUsage();
  const alive = await ctx.vms.probeVm(buildFirecrackerHandle(kernelVMID));

  expect({
    state: imp?.state,
    vmID: imp?.vmId,
    alive,
    chargedMib: usage.usedMib,
    restores: ctx.fake.restorePlans.length - priorRestores,
  }).toStrictEqual({ state: 'error', vmID: kernelVMID, alive: true, chargedMib: 512, restores: 1 });
});

test('it boots no kernel beside a restored VM that survives its kill, and keeps the template held for it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  const built = await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  ctx.fake.queue('claim', 'fail');
  ctx.fake.queue('restoreKill', 'fail');

  const creating = createReadyImp(ctx.client, { name: 'second', vcpus: 1, memoryMib: 256 });

  await Promise.allSettled([creating]);

  const second = await readImpByName(ctx.db, 'second');

  expect({
    state: second?.state,
    boots: ctx.fake.boots.map((boot) => boot.hostname),
    holders: await readArtifactHolders(ctx.db, built.artifactId),
  }).toStrictEqual({ state: 'error', boots: ['first'], holders: [`imp:${second?.id}`] });
});

test('it counts the template a build left ready in the host info', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  const info = await ctx.client.system.info();

  expect(info.host?.bootTemplates).toBe(1);
});

test('it removes a template whose parked agent never answers, though an earlier restore of it succeeded', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  await createReadyImp(ctx.client, { name: 'second', vcpus: 1, memoryMib: 256 });

  ctx.fake.queue('parkedAgent', 'fail');

  await createReadyImp(ctx.client, { name: 'third', vcpus: 1, memoryMib: 256 });

  const key = buildTemplateKey(ctx.readIdentity(), { vcpus: 1, memoryMib: 256 });

  expect(ctx.fake.boots.map((boot) => boot.hostname)).toStrictEqual(['first', 'third']);

  const keys = await ctx.readTemplateKeys();

  expect(keys).not.toContain(key);
});

test('it keeps a template whose parked agent timed out while another restore of it succeeded', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  ctx.fake.queue('restore', 'hang', 'ok');
  ctx.fake.queue('parkedAgent', 'ok', 'fail');

  const slow = createReadyImp(ctx.client, { name: 'slow', vcpus: 1, memoryMib: 256 });

  await waitFor(() => {
    expect(ctx.fake.countHungCalls()).toBe(1);
  });

  await createReadyImp(ctx.client, { name: 'quick', vcpus: 1, memoryMib: 256 });

  ctx.fake.releaseHangs();

  await slow;

  const key = buildTemplateKey(ctx.readIdentity(), { vcpus: 1, memoryMib: 256 });

  expect(ctx.fake.boots.map((boot) => boot.hostname)).toStrictEqual(['first', 'slow']);

  const keys = await ctx.readTemplateKeys();

  expect(keys).toContain(key);
});

test('it keeps the template for the next imp after a restore fails past the claim', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  ctx.fake.queue('claim', 'fail');

  await createReadyImp(ctx.client, { name: 'second', vcpus: 1, memoryMib: 256 });
  await createReadyImp(ctx.client, { name: 'third', vcpus: 1, memoryMib: 256 });

  expect(ctx.fake.boots.map((boot) => boot.hostname)).toStrictEqual(['first', 'second']);
  expect(ctx.fake.restores.map((restore) => restore.hostname)).toStrictEqual(['third']);
  expect(ctx.fake.templateBuilds).toHaveLength(1);
});

test('it fails a create whose clone fails before any restore', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  ctx.disk.setCloneFailing(true);

  const creating = createReadyImp(ctx.client, { name: 'second', vcpus: 1, memoryMib: 256 });

  await expect(creating).rejects.toMatchObject({ code: 'CREATE_FAILED' });

  expect(ctx.fake.restorePlans).toBeEmpty();
});

test('it removes the imp and lease before launching a VM when the clone writes no disk', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.disk.setCloneEmpty(true);

  await expect(
    createReadyImp(ctx.client, { name: 'empty', vcpus: 1, memoryMib: 256 }),
  ).rejects.toMatchObject({
    code: 'CREATE_FAILED',
  });

  const leases = await listSlotLeases(ctx.db);
  const imps = await listImps(ctx.db);

  expect(ctx.disk.clones).toHaveLength(1);
  expect(ctx.fake.attachments.size).toBe(0);
  expect(ctx.fake.alive.size).toBe(0);
  expect(imps).toBeEmpty();
  expect(leases).toBeEmpty();
  expect(readImpIds(ctx.dataDir)).toBeEmpty();
});

test('it keeps the template through more failed clones than turn a key off', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  const aliveBefore = ctx.fake.alive.size;

  ctx.disk.setCloneFailing(true);

  await expect(
    createReadyImp(ctx.client, { name: 'second', vcpus: 1, memoryMib: 256 }),
  ).rejects.toMatchObject({
    code: 'CREATE_FAILED',
  });

  await expect(
    createReadyImp(ctx.client, { name: 'third', vcpus: 1, memoryMib: 256 }),
  ).rejects.toMatchObject({
    code: 'CREATE_FAILED',
  });

  await expect(
    createReadyImp(ctx.client, { name: 'fourth', vcpus: 1, memoryMib: 256 }),
  ).rejects.toMatchObject({
    code: 'CREATE_FAILED',
  });

  const second = await readImpByName(ctx.db, 'second');
  const third = await readImpByName(ctx.db, 'third');
  const fourth = await readImpByName(ctx.db, 'fourth');

  const plansAfterFailures = [...ctx.fake.restorePlans];

  ctx.disk.setCloneFailing(false);

  await createReadyImp(ctx.client, { name: 'fifth', vcpus: 1, memoryMib: 256 });

  const key = buildTemplateKey(ctx.readIdentity(), { vcpus: 1, memoryMib: 256 });

  expect([second, third, fourth]).toStrictEqual([undefined, undefined, undefined]);
  expect(plansAfterFailures).toBeEmpty();
  expect(ctx.fake.alive.size).toBe(aliveBefore + 1);
  expect(ctx.fake.boots.map((boot) => boot.hostname)).toStrictEqual(['first']);

  const keys = await ctx.readTemplateKeys();

  expect(keys).toContain(key);
  expect(ctx.fake.restores.map((restore) => restore.hostname)).toStrictEqual(['fifth']);
});

test('it ends the restored VM and removes the imp when the grow after the clone fails, and keeps the template', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  const aliveBefore = ctx.fake.alive.size;

  ctx.growth.fails = true;

  const create = (name: string) =>
    toSettledResult(createReadyImp(ctx.client, { name, vcpus: 1, memoryMib: 256, diskMib: 2048 }));

  const outcomes = [await create('second'), await create('third'), await create('fourth')];

  const second = await readImpByName(ctx.db, 'second');
  const third = await readImpByName(ctx.db, 'third');
  const fourth = await readImpByName(ctx.db, 'fourth');

  ctx.growth.fails = false;

  await createReadyImp(ctx.client, { name: 'fifth', vcpus: 1, memoryMib: 256 });

  const key = buildTemplateKey(ctx.readIdentity(), { vcpus: 1, memoryMib: 256 });
  const failed = { status: 'rejected', reason: { code: 'CREATE_FAILED' } };

  expect(outcomes).toMatchObject([failed, failed, failed]);
  expect([second, third, fourth]).toStrictEqual([undefined, undefined, undefined]);
  expect(ctx.fake.restorePlans).toHaveLength(4);
  expect(ctx.fake.alive.size).toBe(aliveBefore + 1);
  expect(ctx.fake.boots.map((boot) => boot.hostname)).toStrictEqual(['first']);

  const keys = await ctx.readTemplateKeys();

  expect(keys).toContain(key);
  expect(ctx.fake.restores.map((restore) => restore.hostname)).toStrictEqual(['fifth']);
  expect(ctx.growth.attempts).toBe(3);
});

test('it keeps the handle of a booting VM that will not stop when the disk grow failed too, after no try of its removal could stop it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.growth.fails = true;

  // three tries of the boot, then three of the create's clean-up
  ctx.fake.queue('stop', 'fail', 'fail', 'fail', 'fail', 'fail', 'fail');

  const creating = createReadyImp(ctx.client, {
    name: 'stuck',
    vcpus: 1,
    memoryMib: 256,
    diskMib: 2048,
  });

  await Promise.allSettled([creating]);

  // the boot parks first, while the create still tries its clean-up
  await waitFor(() => {
    const parked = ctx.impd.governed.operations.listParked();

    expect(parked.map((entry) => entry.kind)).toStrictEqual(['vm.boot', 'imp.new']);
  });

  const stuck = await readImpByName(ctx.db, 'stuck');

  expect({
    stopAttempts: ctx.fake.countStopAttempts(),
    state: stuck?.state,
    vmId: stuck?.vmId,
    alive: ctx.fake.alive.size,
  }).toStrictEqual({
    state: 'error',
    vmId: expect.any(String),
    alive: 1,
    stopAttempts: 6,
  });

  invariant(stuck !== undefined && stuck.vmId !== null);

  expect(ctx.fake.findPid(stuck.vmId)).not.toBeNull();
  expect(ctx.growth.attempts).toBe(1);
});

test('it claims the identity reset an imp owes with a restore, and clears it once done', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });
  await ctx.client.imps.stop({ name: 'first' });

  await seedImpIdentityResetPending(ctx, created.id);

  await ctx.client.imps.start({ name: 'first' });

  const first = await readImpByName(ctx.db, 'first');

  expect(ctx.fake.restores.map((restore) => restore.isIdentityReset)).toStrictEqual([true]);
  expect(first?.isIdentityResetPending).toBe(false);
});

test('it never waits for the template build of a shape with no template yet', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const held = ctx.fake.hold('template');

  ctx.stack.defer(() => {
    held.release();
  });

  await createReadyImp(ctx.client, { name: 'once', vcpus: 1, memoryMib: 256 });

  const created = await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  await held.reached;

  expect(created.state).toBe('running');
});

test('it runs a jailed restore as the imp, with the template and its drive bound in', async () => {
  const ctx = await setupTest({ isJailed: true });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'once', vcpus: 1, memoryMib: 256 });
  await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  await ctx.templates.stop();

  await createReadyImp(ctx.client, { name: 'second', vcpus: 1, memoryMib: 256 });

  const key = buildTemplateKey(ctx.readIdentity(), { vcpus: 1, memoryMib: 256 });

  const second = await readImpByName(ctx.db, 'second');
  const files = await ctx.readTemplateFiles(key);

  invariant(typeof second?.jailUid === 'number');

  expect(ctx.fake.boots.map((boot) => boot.hostname)).toStrictEqual(['once', 'first']);
  expect(ctx.fake.restorePlans).toHaveLength(1);

  expect(ctx.fake.restorePlans[0]).toMatchObject({
    jail: { uid: second.jailUid, gid: second.jailUid },
    vmstate: files.vmstate,
    memFile: files.memFile,
    systemDrivePath: ctx.readIdentity().systemDrivePath,
    placeholderPath: join(ctx.dataDir, 'templates', 'placeholder.ext4'),
    cgroup: { procsPath: `/sys/fs/cgroup/imps/${second.id}/cgroup.procs` },
  });
});

test('it starts a jailed restore only once the clone is in place', async () => {
  const ctx = await setupTest({ isJailed: true });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  const clone = ctx.disk.holdClone();

  const creating = createReadyImp(ctx.client, {
    name: 'second',
    vcpus: 1,
    memoryMib: 256,
    diskMib: 2048,
  });

  await clone.reached;

  const restoresDuringClone = ctx.fake.restorePlans.length;

  clone.release();

  await creating;

  expect(restoresDuringClone).toBe(0);
  expect(ctx.fake.restores.map((restore) => restore.hostname)).toStrictEqual(['second']);
});

test('it overlaps a jailed restore with the grow of its disk', async () => {
  const ctx = await setupTest({ isJailed: true });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  const grow = ctx.disk.holdGrow();

  const creating = createReadyImp(ctx.client, {
    name: 'second',
    vcpus: 1,
    memoryMib: 256,
    diskMib: 2048,
  });

  await grow.reached;

  await waitFor(() => {
    expect(ctx.fake.restorePlans).toHaveLength(1);
  });

  grow.release();

  const second = await creating;

  expect(second.state).toBe('running');
  expect(ctx.fake.restores.map((restore) => restore.hostname)).toStrictEqual(['second']);
});

test('it restores a boot template for a create while four wakes hold every wake slot', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'once', vcpus: 1, memoryMib: 256 });
  await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  await ctx.templates.stop();

  const sleepers = ['a', 'b', 'c', 'd'];

  await Promise.all(
    sleepers.map((name) => createReadyImp(ctx.client, { name, vcpus: 1, memoryMib: 256 })),
  );

  await Promise.all(sleepers.map((name) => ctx.client.imps.sleep({ name })));

  ctx.fake.queue('wake', 'hang', 'hang', 'hang', 'hang');

  const wakes = sleepers.map((name) => waitForOutcome(ctx.client.imps.wake({ name }), 10_000));

  await waitFor(() => {
    expect(ctx.fake.countHungCalls()).toBe(4);
  });

  const restoresBefore = ctx.fake.restorePlans.length;

  const created = await waitForOutcome(
    createReadyImp(ctx.client, { name: 'fresh', vcpus: 1, memoryMib: 256 }),
    5000,
  );

  const restored = ctx.fake.restorePlans.length - restoresBefore;

  ctx.fake.releaseHangs();

  const woke = await Promise.all(wakes);

  expect(created).toBe('done');
  expect(restored).toBe(1);
  expect(woke).toStrictEqual(['done', 'done', 'done', 'done']);
});

test('it boots four imps whose wakes failed from a boot template while they hold every wake slot', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'once', vcpus: 1, memoryMib: 256 });
  await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  await ctx.templates.stop();

  const sleepers = ['a', 'b', 'c', 'd'];

  await Promise.all(
    sleepers.map((name) => createReadyImp(ctx.client, { name, vcpus: 1, memoryMib: 256 })),
  );

  await Promise.all(sleepers.map((name) => ctx.client.imps.sleep({ name })));

  const restoresBefore = ctx.fake.restorePlans.length;

  ctx.fake.queue('wake', 'fail', 'fail', 'fail', 'fail');

  const woke = await Promise.all(
    sleepers.map((name) => waitForOutcome(ctx.client.imps.wake({ name }), 5000)),
  );

  expect(woke).toStrictEqual(['done', 'done', 'done', 'done']);
  expect(ctx.fake.restorePlans.length - restoresBefore).toBe(4);
});

test('it holds a fifth template restore until one of four running restores ends', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'once', vcpus: 1, memoryMib: 256 });
  await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  await ctx.templates.stop();

  const restoresBefore = ctx.fake.restorePlans.length;

  ctx.fake.queue('restore', 'hang', 'hang', 'hang', 'hang', 'hang');

  const names = ['a', 'b', 'c', 'd', 'e'];

  const creates = names.map((name) =>
    waitForOutcome(createReadyImp(ctx.client, { name, vcpus: 1, memoryMib: 256 }), 10_000),
  );

  await waitFor(async () => {
    expect(ctx.fake.countHungCalls()).toBe(4);

    const listed = await listImps(ctx.db);

    expect(listed.map((imp) => imp.name)).toIncludeAllMembers(names);
  });

  const restoresWhileHeld = ctx.fake.restorePlans.length - restoresBefore;
  const pendingWhileHeld = creates.filter((create) => Bun.peek.status(create) === 'pending');

  ctx.fake.releaseHangs();

  await waitFor(() => {
    expect(ctx.fake.countHungCalls()).toBe(1);
  });

  const restoresOnceFreed = ctx.fake.restorePlans.length - restoresBefore;

  ctx.fake.releaseHangs();

  const created = await Promise.all(creates);

  expect(restoresWhileHeld).toBe(4);
  expect(pendingWhileHeld).toHaveLength(5);
  expect(restoresOnceFreed).toBe(5);
  expect(created).toStrictEqual(['done', 'done', 'done', 'done', 'done']);
});

test('it holds the template for the imp that restored from it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  const second = await createReadyImp(ctx.client, { name: 'second', vcpus: 1, memoryMib: 256 });

  const key = buildTemplateKey(ctx.readIdentity(), { vcpus: 1, memoryMib: 256 });

  const tagged = await readBootTemplates(ctx.db);

  const template = tagged.find((found) => found.key === key)?.artifact;

  invariant(template, 'the template is gone');

  const holders = await readArtifactHolders(ctx.db, template.id);

  expect(holders).toStrictEqual([`imp:${second.id}`]);
});

test('it lets the template go when the imp that restored from it sleeps', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  await createReadyImp(ctx.client, { name: 'second', vcpus: 1, memoryMib: 256 });

  const key = buildTemplateKey(ctx.readIdentity(), { vcpus: 1, memoryMib: 256 });

  const tagged = await readBootTemplates(ctx.db);

  const template = tagged.find((found) => found.key === key)?.artifact;

  invariant(template, 'the template is gone');

  await ctx.client.imps.sleep({ name: 'second' });

  const holders = await readArtifactHolders(ctx.db, template.id);

  expect(holders).toStrictEqual([]);
});

test('it lets the template go when the imp that restored from it stops', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  await createReadyImp(ctx.client, { name: 'second', vcpus: 1, memoryMib: 256 });

  const key = buildTemplateKey(ctx.readIdentity(), { vcpus: 1, memoryMib: 256 });

  const tagged = await readBootTemplates(ctx.db);

  const template = tagged.find((found) => found.key === key)?.artifact;

  invariant(template, 'the template is gone');

  await ctx.client.imps.stop({ name: 'second' });

  const holders = await readArtifactHolders(ctx.db, template.id);

  expect(holders).toStrictEqual([]);
});

test('it lets the template go when its restore fails and the kernel boots', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  const built = await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  ctx.fake.queue('restore', 'fail');

  await createReadyImp(ctx.client, { name: 'second', vcpus: 1, memoryMib: 256 });

  const holders = await readArtifactHolders(ctx.db, built.artifactId);

  expect(holders).toStrictEqual([]);
});

test('it lets the template go when the disk grow after its restore fails', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  const built = await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  ctx.growth.fails = true;

  await Promise.allSettled([
    createReadyImp(ctx.client, { name: 'second', vcpus: 1, memoryMib: 256, diskMib: 2048 }),
  ]);

  const holders = await readArtifactHolders(ctx.db, built.artifactId);

  expect(holders).toStrictEqual([]);
  expect(ctx.growth.attempts).toBe(1);
});

test('it boots the kernel and builds no template while namespaces are off', async () => {
  const stack = new AsyncDisposableStack();

  const disk = buildStubDiskTools();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, {
    env: { IMP_BOOT_TEMPLATES: 'true', IMP_GUEST_NETNS: 'false' },
    cloneDisk: disk.cloneDisk,
    growFilesystem: disk.growFilesystem,
  });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'one', vcpus: 1, memoryMib: 256 });
  await createReadyImp(ctx.client, { name: 'two', vcpus: 1, memoryMib: 256 });
  await createReadyImp(ctx.client, { name: 'three', vcpus: 1, memoryMib: 256 });

  expect({
    boots: ctx.fake.boots.map((boot) => boot.hostname),
    restores: ctx.fake.restores,
    builds: ctx.fake.templateBuilds,
    hasTemplates: ctx.imps.bootTemplates !== null,
  }).toStrictEqual({
    boots: ['one', 'two', 'three'],
    restores: [],
    builds: [],
    hasTemplates: false,
  });
});

test('it boots a stopped imp again through a restore on the namespace it kept', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'once', vcpus: 1, memoryMib: 256 });
  await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  await ctx.templates.stop();

  await createReadyImp(ctx.client, { name: 'second', vcpus: 1, memoryMib: 256 });

  await ctx.client.imps.stop({ name: 'second' });

  const alive = ctx.fake.alive.size;
  const trace = buildOperationTrace(ctx.db);

  await ctx.client.imps.start({ name: 'second' });

  const completed = trace.read();

  const imp = await readImpByName(ctx.db, 'second');
  const lease = await ctx.readLease('second');

  expect({
    restores: ctx.fake.restores.map((restore) => restore.hostname),
    writes: completed.writes.length,
    rolledBack: completed.rolledBack,
    vms: ctx.fake.alive.size - alive,
    state: imp?.state,
    lease: lease?.state,
    broken: await readBrokenInvariants(ctx, true),
  }).toStrictEqual({
    restores: ['second', 'second'],
    writes: 11,
    rolledBack: [],
    vms: 1,
    state: 'running',
    lease: 'open',
    broken: [],
  });
});

// The restore of a stopped imp makes 11 operation writes. Each is cut once before its commit and
// once after it. A later start restores the imp again, once.
test.each([
  { moment: 'before-commit', stop: 1, operations: ['succeeded'], lease: 'claiming' },
  { moment: 'before-commit', stop: 2, operations: ['succeeded', 'failed'], lease: 'claiming' },
  { moment: 'before-commit', stop: 3, operations: ['succeeded', 'failed'], lease: 'claiming' },
  { moment: 'before-commit', stop: 4, operations: ['succeeded', 'failed'], lease: 'claiming' },
  { moment: 'before-commit', stop: 5, operations: ['succeeded', 'failed'], lease: 'claiming' },
  { moment: 'before-commit', stop: 6, operations: ['succeeded', 'failed'], lease: 'claiming' },
  { moment: 'before-commit', stop: 7, operations: ['succeeded', 'failed'], lease: 'claiming' },
  { moment: 'before-commit', stop: 8, operations: ['succeeded', 'failed'], lease: 'claiming' },
  { moment: 'before-commit', stop: 9, operations: ['succeeded', 'failed'], lease: 'claiming' },
  { moment: 'before-commit', stop: 10, operations: ['succeeded', 'failed'], lease: 'claiming' },
  { moment: 'before-commit', stop: 11, operations: ['succeeded', 'succeeded'], lease: 'open' },
  { moment: 'after-commit', stop: 1, operations: ['succeeded', 'failed'], lease: 'claiming' },
  { moment: 'after-commit', stop: 2, operations: ['succeeded', 'failed'], lease: 'claiming' },
  { moment: 'after-commit', stop: 3, operations: ['succeeded', 'failed'], lease: 'claiming' },
  { moment: 'after-commit', stop: 4, operations: ['succeeded', 'failed'], lease: 'claiming' },
  { moment: 'after-commit', stop: 5, operations: ['succeeded', 'failed'], lease: 'claiming' },
  { moment: 'after-commit', stop: 6, operations: ['succeeded', 'failed'], lease: 'claiming' },
  { moment: 'after-commit', stop: 7, operations: ['succeeded', 'failed'], lease: 'claiming' },
  { moment: 'after-commit', stop: 8, operations: ['succeeded', 'failed'], lease: 'claiming' },
  { moment: 'after-commit', stop: 9, operations: ['succeeded', 'failed'], lease: 'claiming' },
  { moment: 'after-commit', stop: 10, operations: ['succeeded', 'succeeded'], lease: 'open' },
  { moment: 'after-commit', stop: 11, operations: ['succeeded', 'succeeded'], lease: 'open' },
] as const)(
  'it settles the template restore of a stopped imp that impd dies in at write $stop $moment, and a later start restores once',
  async (row) => {
    const killer = buildOperationKiller({ stopAt: 'unarmed', moment: row.moment });

    const ctx = await setupTest({ wrapDatabase: killer.wrap });

    await ctx.prepareShape();

    await createReadyImp(ctx.client, { name: 'second', vcpus: 1, memoryMib: 256 });

    await ctx.client.imps.stop({ name: 'second' });

    const [original] = await readOperationsOfKind(ctx.db, TEMPLATE_RESTORE_KIND);

    invariant(original);

    const claimsBefore = ctx.fake.restores.length;
    const trace = buildOperationTrace(ctx.db);

    killer.arm(row.stop);

    ignoreRejection(
      ctx.client.imps.start({ name: 'second' }),
      'the test replaces impd during this call, and reads what the next impd finds',
    );

    await killer.stopped;

    const writes = [
      'vm.template-restore queued',
      'vm.template-restore running, launch running',
      'launch undo',
      'launch succeeded, loadMemory running',
      'loadMemory undo',
      'loadMemory succeeded, resume running',
      'resume succeeded, waitForGuest running',
      'waitForGuest succeeded, claimGuest running',
      'claimGuest undo',
      'claimGuest succeeded',
      'vm.template-restore succeeded',
    ];

    expect(trace.read()).toStrictEqual({
      writes: writes.slice(0, row.stop),
      rolledBack: row.moment === 'before-commit' ? [row.stop] : [],
    });

    // what the dead impd left: a lease row or a ruleset that is open is one for a claim that the
    // agent answered
    const leaseAtCut = await ctx.readLease('second');
    const rulesetAtCut = await ctx.readRuleset('second');

    const claimsAtCut = ctx.fake.restores.length - claimsBefore;
    const plansAtCut = ctx.fake.restorePlans.length;

    await ctx.restartImpd();
    await ctx.imps.waitForLifecycle();

    const restores = await readOperationsOfKind(ctx.db, TEMPLATE_RESTORE_KIND);

    const operations = restores.toSorted(
      (left, right) => Number(right.id === original.id) - Number(left.id === original.id),
    );

    const stopped = await readImpByName(ctx.db, 'second');
    const lease = await ctx.readLease('second');
    const templateKeys = await ctx.readTemplateKeys();

    expect([
      [leaseAtCut?.state, claimsAtCut],
      [rulesetAtCut, claimsAtCut],
    ]).not.toContainEqual(['open', 0]);

    expect({
      operations: operations.map((operation) => operation.state),
      restoredVms: operations.map((operation) =>
        ctx.fake.findPid(WakeParamsSchema.parse(operation.params).vmId),
      ),
      launchesAfterRestart: ctx.fake.restorePlans.length - plansAtCut,
      claimsPerVm: [...ctx.fake.claimCounts.values()],
      imp: stopped?.state,
      lease: lease?.state,
      templates: templateKeys.length,
      broken: await readBrokenInvariants(ctx, true),
    }).toStrictEqual({
      operations: [...row.operations],
      restoredVms: expect.toSatisfyAll((pid: number | null) => pid === null),
      launchesAfterRestart: 0,
      claimsPerVm: expect.toSatisfyAll((count: number) => count <= 1),
      imp: 'stopped',
      lease: row.lease,
      templates: 1,
      broken: [],
    });

    const restoresBeforeStart = ctx.fake.restores.length;

    await ctx.client.imps.start({ name: 'second' });

    const started = await readImpByName(ctx.db, 'second');
    const restartedLease = await ctx.readLease('second');

    expect({
      restores: ctx.fake.restores.length - restoresBeforeStart,
      imp: started?.state,
      lease: restartedLease?.state,
      broken: await readBrokenInvariants(ctx, true),
    }).toStrictEqual({ restores: 1, imp: 'running', lease: 'open', broken: [] });
  },
);

test('it fails a start whose template restore is cut after its claim answered and before its step commits, and the lease shuts, the VM goes and the imp stays stopped', async () => {
  const ctx = await setupTest();

  await ctx.prepareShape();
  await ctx.client.imps.stop({ name: 'first' });

  const hold = ctx.fake.holdCall('claimParkedGuest', 'after');

  ignoreRejection(
    ctx.client.imps.start({ name: 'first' }),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await hold.reached;

  const leaseAtCut = await ctx.readLease('first');

  const atCut = {
    claims: ctx.fake.restores.length,
    lease: leaseAtCut?.state,
    ruleset: await ctx.readRuleset('first'),
  };

  await ctx.restartImpd();

  hold.release();

  await ctx.imps.waitForLifecycle();

  const [restore] = await readOperationsOfKind(ctx.db, TEMPLATE_RESTORE_KIND);
  const imp = await readImpByName(ctx.db, 'first');
  const lease = await ctx.readLease('first');

  expect({
    atCut,
    operation: restore?.state,
    claimStep: restore?.steps.find((step) => step.name === 'claimGuest')?.state,
    vm: ctx.fake.findPid(WakeParamsSchema.parse(restore?.params).vmId),
    imp: imp?.state,
    lease: lease?.state,
    ruleset: await ctx.readRuleset('first'),
    broken: await readBrokenInvariants(ctx, true),
  }).toStrictEqual({
    atCut: { claims: 1, lease: 'claiming', ruleset: 'claiming' },
    operation: 'failed',
    claimStep: 'failed',
    vm: null,
    imp: 'stopped',
    lease: 'claiming',
    ruleset: 'claiming',
    broken: [],
  });
});

test('it fails the restore of a stopped imp cut after its claim answered and before its step commits, and its next start restores again', async () => {
  const ctx = await setupTest();

  await ctx.prepareShape();

  await createReadyImp(ctx.client, { name: 'second', vcpus: 1, memoryMib: 256 });

  await ctx.client.imps.stop({ name: 'second' });

  const hold = ctx.fake.holdCall('claimParkedGuest', 'after');

  ignoreRejection(
    ctx.client.imps.start({ name: 'second' }),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await hold.reached;

  await ctx.restartImpd();

  hold.release();

  await ctx.imps.waitForLifecycle();

  const stopped = await readImpByName(ctx.db, 'second');
  const lease = await ctx.readLease('second');

  const restoresBeforeStart = ctx.fake.restores.length;

  await ctx.client.imps.start({ name: 'second' });

  const started = await readImpByName(ctx.db, 'second');

  expect({
    stopped: { imp: stopped?.state, lease: lease?.state },
    restores: ctx.fake.restores.length - restoresBeforeStart,
    started: started?.state,
    broken: await readBrokenInvariants(ctx, true),
  }).toStrictEqual({
    stopped: { imp: 'stopped', lease: 'claiming' },
    restores: 1,
    started: 'running',
    broken: [],
  });
});

test('it fails a template restore that a restart cut before its launch, and launches nothing, whatever params it stored', async () => {
  const baseline = buildOperationKiller({
    stopAt: Number.MAX_SAFE_INTEGER,
    moment: 'after-commit',
  });

  const baselineCtx = await setupTest({ wrapDatabase: baseline.wrap });

  await baselineCtx.prepareShape();
  await baselineCtx.client.imps.stop({ name: 'first' });

  const setupWrites = baseline.countWrites();
  const killer = buildOperationKiller({ stopAt: setupWrites + 1, moment: 'after-commit' });

  const ctx = await setupTest({ wrapDatabase: killer.wrap });

  await ctx.prepareShape();
  await ctx.client.imps.stop({ name: 'first' });

  ignoreRejection(
    ctx.client.imps.start({ name: 'first' }),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await killer.stopped;

  const [cut] = await readOperationsOfKind(ctx.db, TEMPLATE_RESTORE_KIND);

  invariant(cut);

  await seedOperationParams(ctx.db, cut.id, {
    ...WakeParamsSchema.parse(cut.params),
    claim: { kind: 'template', hostname: 'stored', dns: [], isIdentityReset: false },
  });

  const plansAtCut = ctx.fake.restorePlans.length;

  await ctx.restartImpd();
  await ctx.imps.waitForLifecycle();

  const [recovered] = await readOperationsOfKind(ctx.db, TEMPLATE_RESTORE_KIND);
  const imp = await readImpByName(ctx.db, 'first');
  const lease = await ctx.readLease('first');

  expect({
    steps: recovered?.steps.map((step) => `${step.name} ${step.state}`),
    launches: ctx.fake.restorePlans.length - plansAtCut,
    claims: ctx.fake.restores,
    imp: imp?.state,
    lease: lease?.state,
    ruleset: await ctx.readRuleset('first'),
    broken: await readBrokenInvariants(ctx, true),
  }).toStrictEqual({
    steps: [
      'launch failed',
      'loadMemory queued',
      'resume queued',
      'waitForGuest queued',
      'claimGuest queued',
    ],
    launches: 0,
    claims: [],
    imp: 'stopped',
    lease: 'claiming',
    ruleset: 'claiming',
    broken: [],
  });
});

test.each([
  {
    name: 'the run of a template restore fails',
    arm: (failure: Failure) => {
      failure.arm();
    },
  },
  {
    name: 'the read of its finished operation fails',
    arm: (failure: Failure) => {
      failure.armRead('operations');
    },
  },
])(
  'it stops the restored VM, shuts its lease, lets the template go and boots no kernel when $name after its claim answered',
  async (row) => {
    const failure = buildTransactionFailure();

    const ctx = await setupTest({ wrapDatabase: failure.wrap });

    await ctx.prepareShape();

    const [template] = await readBootTemplates(ctx.db);

    invariant(template, 'the shape has no template');

    const hold = ctx.fake.holdCall('waitForGuest', 'before');
    const creating = ctx.imps.createImp({ name: 'second', vcpus: 1, memoryMib: 256 });

    await hold.reached;

    const bootsBefore = ctx.fake.boots.length;
    const aliveBefore = ctx.fake.alive.size;

    row.arm(failure);
    hold.release();

    const outcome = await waitForOutcome(creating, 5000);
    const imp = await readImpByName(ctx.db, 'second');
    const lease = await ctx.readLease('second');

    expect({
      outcome,
      bootsAfter: ctx.fake.boots.length - bootsBefore,
      aliveAfter: ctx.fake.alive.size - aliveBefore,
      imp: imp?.state,
      lease: lease?.state,
      ruleset: await ctx.readRuleset('second'),
      holders: await readArtifactHolders(ctx.db, template.artifact.id),
    }).toStrictEqual({
      outcome: 'failed',
      bootsAfter: 0,
      aliveAfter: -1,
      imp: 'error',
      lease: 'claiming',
      ruleset: 'claiming',
      holders: [],
    });
  },
);

test.each([
  {
    name: 'the run fails',
    skip: 0,
    retries: 0,
    error: /did not close: cannot load the closed ruleset/u,
  },
  {
    name: 'the claim commit fails',
    skip: 2,
    retries: 2,
    error: /^cannot load the closed ruleset/u,
  },
])(
  'it fails the start with the close error and lets the template go when $name and the lease will not close',
  async (row) => {
    const failure = buildTransactionFailure();

    const ctx = await setupTest({ wrapDatabase: failure.wrap });

    await ctx.prepareShape();

    const [template] = await readBootTemplates(ctx.db);

    invariant(template, 'the shape has no template');

    await createReadyImp(ctx.client, { name: 'second', vcpus: 1, memoryMib: 256 });

    await ctx.client.imps.stop({ name: 'second' });

    const hold = ctx.fake.holdCall('waitForGuest', 'before');
    const starting = ctx.client.imps.start({ name: 'second' });

    await hold.reached;

    // The runner checks for a child and then a cancellation before committing the claim.
    failure.arm(row.skip);

    ctx.closedRulesetFailure.isArmed = true;
    ctx.closedRulesetFailure.retries = row.retries;

    hold.release();

    const outcome = await waitForOutcome(starting, 5000);
    const imp = await readImpByName(ctx.db, 'second');
    const lease = await ctx.readLease('second');

    expect({
      outcome,
      imp: imp?.state,
      error: imp?.error,
      lease: lease?.state,
      ruleset: await ctx.readRuleset('second'),
      holders: await readArtifactHolders(ctx.db, template.artifact.id),
    }).toStrictEqual({
      outcome: 'failed',
      imp: 'error',
      error: expect.stringMatching(row.error),
      lease: 'claiming',
      ruleset: 'open',
      holders: [],
    });
  },
);

test('it keeps the close error of the lease when the first stop of the VM fails and the retry succeeds', async () => {
  const failure = buildTransactionFailure();

  const ctx = await setupTest({ wrapDatabase: failure.wrap });

  await ctx.prepareShape();

  await createReadyImp(ctx.client, { name: 'second', vcpus: 1, memoryMib: 256 });

  await ctx.client.imps.stop({ name: 'second' });

  const hold = ctx.fake.holdCall('waitForGuest', 'before');
  const starting = ctx.client.imps.start({ name: 'second' });

  await hold.reached;

  const aliveBefore = ctx.fake.alive.size;

  failure.arm();

  ctx.closedRulesetFailure.isArmed = true;

  ctx.fake.queue('stop', 'fail');
  hold.release();

  const outcome = await waitForOutcome(starting, 5000);
  const imp = await readImpByName(ctx.db, 'second');

  expect({
    outcome,
    imp: imp?.state,
    error: imp?.error,
    aliveAfter: ctx.fake.alive.size - aliveBefore,
  }).toStrictEqual({
    outcome: 'failed',
    imp: 'error',
    error: expect.stringMatching(/did not close: cannot load the closed ruleset/u),
    aliveAfter: -1,
  });
});

test.each([
  { name: 'the run fails', skip: 0, retries: 0 },
  { name: 'the claim commit fails', skip: 2, retries: 2 },
])(
  'it loads the closed ruleset at the next start of an imp whose failed template restore could not close its lease when $name',
  async (row) => {
    const failure = buildTransactionFailure();

    const ctx = await setupTest({ wrapDatabase: failure.wrap });

    await ctx.prepareShape();

    await createReadyImp(ctx.client, { name: 'second', vcpus: 1, memoryMib: 256 });

    await ctx.client.imps.stop({ name: 'second' });

    const failedHold = ctx.fake.holdCall('waitForGuest', 'before');
    const failing = ctx.client.imps.start({ name: 'second' });

    await failedHold.reached;

    // The runner checks for a child and then a cancellation before committing the claim.
    failure.arm(row.skip);

    ctx.closedRulesetFailure.isArmed = true;
    ctx.closedRulesetFailure.retries = row.retries;

    failedHold.release();

    await expect(failing).rejects.toThrow();

    ctx.advance(60_000);

    await waitFor(() => {
      expect(ctx.impd.governed.operations.listParked()).toStrictEqual([]);
    });

    await ctx.imps.waitForLifecycle();

    const hold = ctx.fake.holdCall('claimParkedGuest', 'before');
    const starting = ctx.client.imps.start({ name: 'second' });

    await hold.reached;

    const rulesetAtClaim = await ctx.readRuleset('second');

    hold.release();

    await starting;

    const imp = await readImpByName(ctx.db, 'second');

    expect({
      rulesetAtClaim,
      imp: imp?.state,
      ruleset: await ctx.readRuleset('second'),
      broken: await readBrokenInvariants(ctx, true),
    }).toStrictEqual({ rulesetAtClaim: 'claiming', imp: 'running', ruleset: 'open', broken: [] });
  },
);

test('it shuts the lease that a template restore opened, and stops the VM, when impd restarts before the claim step commits', async () => {
  const ctx = await setupTest();

  await ctx.prepareShape();
  await ctx.client.imps.stop({ name: 'first' });

  const hold = ctx.fake.holdCall('waitForGuest', 'before');

  ignoreRejection(
    ctx.client.imps.start({ name: 'first' }),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await hold.reached;

  const leaseAtCut = await ctx.readLease('first');

  const atCut = { lease: leaseAtCut?.state, ruleset: await ctx.readRuleset('first') };

  await ctx.restartImpd();

  hold.release();

  await ctx.imps.waitForLifecycle();

  const [restore] = await readOperationsOfKind(ctx.db, TEMPLATE_RESTORE_KIND);
  const imp = await readImpByName(ctx.db, 'first');
  const lease = await ctx.readLease('first');

  expect({
    atCut,
    operation: restore?.state,
    vm: ctx.fake.findPid(WakeParamsSchema.parse(restore?.params).vmId),
    imp: imp?.state,
    lease: lease?.state,
    ruleset: await ctx.readRuleset('first'),
    broken: await readBrokenInvariants(ctx, true),
  }).toStrictEqual({
    atCut: { lease: 'open', ruleset: 'open' },
    operation: 'failed',
    vm: null,
    imp: 'stopped',
    lease: 'claiming',
    ruleset: 'claiming',
    broken: [],
  });
});

// A sleeping imp whose memory no longer fits the host gives the wake up before any load, so the
// row stays `sleeping` while a template restore boots it. The restore's last write is the operation
// that ends, and impd dies there, before the boot record of the imp commits.

test.each([
  { step: 'waitForGuest', moment: 'before' },
  { step: 'claimParkedGuest', moment: 'after' },
] as const)(
  'it finishes a create from a template with one VM when impd restarts $moment $step',
  async (row) => {
    const ctx = await setupTest();

    await ctx.prepareShape();

    const aliveBefore = ctx.fake.alive.size;
    const hold = ctx.fake.holdCall(row.step, row.moment);

    const creating = await ctx.client.imps.startCreate({
      name: 'second',
      vcpus: 1,
      memoryMib: 256,
    });

    await hold.reached;

    await ctx.restartImpd();

    hold.release();

    await waitForOperation(ctx.client, creating.id);

    const imp = await readImpByName(ctx.db, 'second');
    const lease = await ctx.readLease('second');
    const broken = await readBrokenInvariants(ctx, true);

    expect([imp?.state, lease?.state]).toStrictEqual(['running', 'open']);
    expect(ctx.fake.alive.size).toBe(aliveBefore + 1);
    expect(broken).toBeEmpty();
  },
);

// A create from a template makes 18 operation writes. Each is cut once before its commit and once
// after it, but for the first, which stores the create.
test.each([
  { moment: 'before-commit', stop: 2 },
  { moment: 'before-commit', stop: 3 },
  { moment: 'before-commit', stop: 4 },
  { moment: 'before-commit', stop: 5 },
  { moment: 'before-commit', stop: 6 },
  { moment: 'before-commit', stop: 7 },
  { moment: 'before-commit', stop: 8 },
  { moment: 'before-commit', stop: 9 },
  { moment: 'before-commit', stop: 10 },
  { moment: 'before-commit', stop: 11 },
  { moment: 'before-commit', stop: 12 },
  { moment: 'before-commit', stop: 13 },
  { moment: 'before-commit', stop: 14 },
  { moment: 'before-commit', stop: 15 },
  { moment: 'before-commit', stop: 16 },
  { moment: 'before-commit', stop: 17 },
  { moment: 'before-commit', stop: 18 },
  { moment: 'after-commit', stop: 1 },
  { moment: 'after-commit', stop: 2 },
  { moment: 'after-commit', stop: 3 },
  { moment: 'after-commit', stop: 4 },
  { moment: 'after-commit', stop: 5 },
  { moment: 'after-commit', stop: 6 },
  { moment: 'after-commit', stop: 7 },
  { moment: 'after-commit', stop: 8 },
  { moment: 'after-commit', stop: 9 },
  { moment: 'after-commit', stop: 10 },
  { moment: 'after-commit', stop: 11 },
  { moment: 'after-commit', stop: 12 },
  { moment: 'after-commit', stop: 13 },
  { moment: 'after-commit', stop: 14 },
  { moment: 'after-commit', stop: 15 },
  { moment: 'after-commit', stop: 16 },
  { moment: 'after-commit', stop: 17 },
  { moment: 'after-commit', stop: 18 },
] as const)(
  'it opens no lease before the claim, and finishes a create from a template with one VM, when impd dies in write $stop $moment',
  async (row) => {
    const killer = buildOperationKiller({ stopAt: 'unarmed', moment: row.moment });

    const ctx = await setupTest({ wrapDatabase: killer.wrap });

    await ctx.prepareShape();

    const aliveBefore = ctx.fake.alive.size;
    const trace = buildOperationTrace(ctx.db);

    killer.arm(row.stop);

    ignoreRejection(
      ctx.client.imps.startCreate({ name: 'second', vcpus: 1, memoryMib: 256 }),
      'the test replaces impd during this call, and reads what the next impd finds',
    );

    await killer.stopped;

    const writes = [
      'imp.new queued',
      'imp.new running, disk running',
      'disk succeeded, boot running',
      'vm.template-restore queued',
      'vm.template-restore running, launch running',
      'launch undo',
      'launch succeeded, loadMemory running',
      'loadMemory undo',
      'loadMemory succeeded, resume running',
      'resume succeeded, waitForGuest running',
      'waitForGuest succeeded, claimGuest running',
      'claimGuest undo',
      'claimGuest succeeded',
      'vm.template-restore succeeded',
      'boot succeeded',
      'finish running',
      'finish succeeded',
      'imp.new succeeded',
    ];

    expect(trace.read()).toStrictEqual({
      writes: writes.slice(0, row.stop),
      rolledBack: row.moment === 'before-commit' ? [row.stop] : [],
    });

    // what the dead impd left: a lease row or a ruleset that is open is one for a claim that the
    // agent answered
    const leaseAtCut = await ctx.readLease('second');
    const rulesetAtCut = await ctx.readRuleset('second');

    const claimsAtCut = ctx.fake.restores.length;

    await ctx.restartImpd();

    const creates = await readOperationsOfKind(ctx.db, 'imp.new');

    const create = creates.at(-1);

    invariant(create);

    await waitForOperation(ctx.client, create.id);

    const imp = await readImpByName(ctx.db, 'second');
    const lease = await ctx.readLease('second');
    const templateKeys = await ctx.readTemplateKeys();

    expect([
      [leaseAtCut?.state, claimsAtCut],
      [rulesetAtCut, claimsAtCut],
    ]).not.toContainEqual(['open', 0]);

    expect({
      imp: imp?.state,
      lease: lease?.state,
      vms: ctx.fake.alive.size - aliveBefore,
      claimsPerVm: [...ctx.fake.claimCounts.values()],
      templates: templateKeys.length,
      broken: await readBrokenInvariants(ctx, true),
    }).toStrictEqual({
      imp: 'running',
      lease: 'open',
      vms: 1,
      claimsPerVm: expect.toSatisfyAll((count: number) => count <= 1),
      templates: 1,
      broken: [],
    });
  },
);

test('it stops the VM that a wake fallback restored, and stops the still-sleeping imp for a wake_fallback boot, when impd restarts before the boot record commits', async () => {
  const baseline = buildOperationKiller({
    stopAt: Number.MAX_SAFE_INTEGER,
    moment: 'after-commit',
  });

  const sleepOnIncompatibleMemory = async (ctx: Awaited<ReturnType<typeof setupTest>>) => {
    await ctx.prepareShape();

    await createReadyImp(ctx.client, { name: 'second', vcpus: 1, memoryMib: 256 });

    await ctx.client.imps.sleep({ name: 'second' });

    const imp = await readImpByName(ctx.db, 'second');

    invariant(imp);

    const meta = await readSleepMeta(ctx.db, imp.id);

    invariant(meta);

    await seedSleepMeta(ctx.db, imp.id, { ...meta, snapshotVersion: '0.0.1' });

    return imp.id;
  };

  const baselineCtx = await setupTest({ wrapDatabase: baseline.wrap });

  await sleepOnIncompatibleMemory(baselineCtx);

  await baselineCtx.client.imps.wake({ name: 'second' });

  const killer = buildOperationKiller({
    stopAt: baseline.countWrites(),
    moment: 'after-commit',
  });

  const ctx = await setupTest({ wrapDatabase: killer.wrap });
  const impId = await sleepOnIncompatibleMemory(ctx);

  ignoreRejection(
    ctx.client.imps.wake({ name: 'second' }),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await killer.stopped;

  const restores = await readOperationsOfKind(ctx.db, TEMPLATE_RESTORE_KIND);

  const restore = restores.at(-1);
  const restoredVm = WakeParamsSchema.parse(restore?.params).vmId;

  const impAtCut = await readImpByName(ctx.db, 'second');

  const atCut = {
    operation: restore?.state,
    isVmAlive: ctx.fake.findPid(restoredVm) !== null,
    imp: impAtCut?.state,
  };

  await ctx.restartImpd();
  await ctx.imps.waitForLifecycle();

  const impAfter = await readImpByName(ctx.db, 'second');

  expect({
    atCut,
    isVmAlive: ctx.fake.findPid(restoredVm) !== null,
    imp: { state: impAfter?.state, next_boot_cause: await readNextBootCause(ctx.db, impId) },
    broken: await readBrokenInvariants(ctx, true),
  }).toStrictEqual({
    atCut: { operation: 'succeeded', isVmAlive: true, imp: 'sleeping' },
    isVmAlive: false,
    imp: { state: 'stopped', next_boot_cause: 'wake_fallback' },
    broken: [],
  });
});

test('it loads the closed ruleset again for a stopped imp whose lease a failed close left claiming', async () => {
  const ctx = await setupTest();

  await ctx.prepareShape();

  await createReadyImp(ctx.client, { name: 'second', vcpus: 1, memoryMib: 256 });

  await ctx.client.imps.stop({ name: 'second' });

  const open = await ctx.readLease('second');

  invariant(open?.attachment.kind === 'netns');

  // a close that wrote its row and failed before it loaded the closed table
  await ctx.imps.guestNetwork.closeLease(open);

  ctx.netnsRulesets.set(open.attachment.netns, 'open');

  const hold = ctx.fake.holdCall('claimParkedGuest', 'before');
  const starting = ctx.client.imps.start({ name: 'second' });

  await hold.reached;

  const rulesetAtClaim = await ctx.readRuleset('second');

  hold.release();

  await starting;

  expect({
    rulesetAtClaim,
    ruleset: await ctx.readRuleset('second'),
    broken: await readBrokenInvariants(ctx, true),
  }).toStrictEqual({ rulesetAtClaim: 'claiming', ruleset: 'open', broken: [] });
});

test.each([
  { title: 'a kernel boot', creates: ['once'], name: 'once', detail: undefined },
  {
    title: 'a template restore',
    creates: ['once', 'first', 'second'],
    name: 'second',
    detail: 'template',
  },
])('it writes restoredFrom on the booted event of $title only for a template', async (row) => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  for (const name of row.creates) {
    await createReadyImp(ctx.client, { name, vcpus: 1, memoryMib: 256 });

    if (name === 'first') {
      await ctx.templates.stop();
    }
  }

  const logID = await ctx.db.log.readLogID();
  const page = await ctx.client.events.list({ after: 0, logID, limit: 1000 });

  const booted = page.events.flatMap((event) =>
    event.ev === 'ImpChanged' && event.reason === 'booted' && event.imp.name === row.name
      ? [event.detail?.restoredFrom]
      : [],
  );

  expect(booted).toStrictEqual([row.detail]);
});

test('it releases a template it held when the host refused the memory limit', async () => {
  const refusal: { run?: (id: string) => void } = {};

  const ctx = await setupTest({
    setGuestMib: (id) => {
      refusal.run?.(id);
    },
  });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dune', vcpus: 1, memoryMib: 256 });

  const built = await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  const held = Promise.withResolvers<string[]>();
  let holder = '';

  refusal.run = (id) => {
    holder = `imp:${id}`;

    held.resolve(readArtifactHolders(ctx.db, built.artifactId));
    throw new Error('memory controller refused the limit');
  };

  await expect(
    createReadyImp(ctx.client, { name: 'ridge', vcpus: 1, memoryMib: 256 }),
  ).rejects.toMatchObject({
    code: 'CREATE_FAILED',
    message: expect.stringContaining('memory controller refused the limit'),
  });

  const before = await held.promise;
  const after = await readArtifactHolders(ctx.db, built.artifactId);

  expect({ before, after }).toStrictEqual({ before: [holder], after: [] });
});

test('it preserves a RAM refusal and removes the imp and lease when the template release fails', async () => {
  const failure = buildTransactionFailure();
  const limit = { refused: false };

  const ctx = await setupTest({
    wrapDatabase: failure.wrap,
    setGuestMib: () => {
      if (limit.refused) {
        failure.arm();

        throw new RefusalError(
          buildImpOverBudgetRefusal('ordinary', {
            budgetMib: 128,
            usedMib: 0,
            requestedMib: 256,
          }),
        );
      }
    },
  });

  await ctx.createTestImage('ubuntu');

  const first = await createReadyImp(ctx.client, { name: 'cove', vcpus: 1, memoryMib: 256 });
  const built = await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  limit.refused = true;

  await expect(
    createReadyImp(ctx.client, { name: 'bluff', vcpus: 1, memoryMib: 256 }),
  ).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });

  await waitFor(async () => {
    const holders = await readArtifactHolders(ctx.db, built.artifactId);
    const imp = await readImpByName(ctx.db, 'bluff');
    const leases = await listSlotLeases(ctx.db);

    expect({ holders, imp, leases: leases.map((entry) => entry.impId) }).toStrictEqual({
      holders: [],
      imp: undefined,
      leases: [first.id],
    });
  });

  expect(ctx.logs).toContainEqual(
    expect.stringContaining('could not release the boot template: the database failed'),
  );
});
