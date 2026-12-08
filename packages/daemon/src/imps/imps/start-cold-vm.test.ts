import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readOperationsOfKind } from '@impz/durable';
import { formatRunPrefix } from '@impz/testing/stand-in/platform/format-run-prefix';
import { readRunOwner } from '@impz/testing/stand-in/platform/read-run-owner';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { listImps, readImpByName } from '../../platform/db/list-imps';
import { buildStubDiskTools } from '../../test-utils/imps/build-stub-disk-tools';
import { readBrokenInvariants } from '../../test-utils/imps/read-broken-invariants';
import { waitForOutcome } from '../../test-utils/imps/wait-for-outcome';
import { buildOperationKiller } from '../../test-utils/platform/build-operation-killer';
import { createStubHostLoad } from '../../test-utils/platform/create-stub-host-load';
import { seedImpIdentityResetPending } from '../../test-utils/platform/seed-imp-identity-reset-pending';
import { buildStubCpuCgroups } from '../../test-utils/vm/build-stub-cpu-cgroups';
import { readArtifactHolders } from '../../test-utils/vm/read-artifact-holders';
import { TEMPLATE_RESTORE_KIND } from '../../vm/runtime/wake-params';
import { readBootTemplates } from '../../vm/storage/artifacts/read-boot-templates';
import { buildTemplateKey } from '../../vm/templates/build-template-key';

async function setupTest(
  config: Readonly<{
    isJailed?: boolean;
    wrapDatabase?: NonNullable<Parameters<typeof startTestImpd>[1]>['wrapDatabase'];
  }> = {},
) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const isJailed = config.isJailed ?? false;
  const cgroups = buildStubCpuCgroups();
  const disk = buildStubDiskTools();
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

  return Object.assign(harness, {
    templates,
    disk,
    stack,
    procRoot,
    readTemplateKeys,
    readTemplateFiles,
  });
}

test('it boots the kernel for the first boot of a shape and builds no template', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.imps.create({ name: 'once', vcpus: 1, memoryMib: 256 });

  expect(ctx.fake.boots.map((boot) => boot.hostname)).toStrictEqual(['once']);
  expect(ctx.fake.templateBuilds).toBeEmpty();
});

test('it builds the template on the second boot of a shape, and the next restores it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.imps.create({ name: 'once', vcpus: 1, memoryMib: 256 });
  await ctx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });
  await ctx.templates.stop();
  await ctx.client.imps.create({ name: 'second', vcpus: 1, memoryMib: 256 });

  const key = buildTemplateKey(ctx.readIdentity(), { vcpus: 1, memoryMib: 256 });

  const second = await readImpByName(ctx.db, 'second');

  expect(ctx.fake.templateBuilds).toStrictEqual([{ vcpus: 1, memoryMib: 256 }]);
  expect(ctx.fake.boots.map((boot) => boot.hostname)).toStrictEqual(['once', 'first']);

  const secondFiles = await ctx.readTemplateFiles(key);

  expect(ctx.fake.restores).toStrictEqual([
    {
      hostname: 'second',
      isIdentityReset: false,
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
  await ctx.client.imps.create({ name: 'once', vcpus: 1, memoryMib: 256 });
  await ctx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });
  await ctx.templates.stop();

  ctx.fake.setGuestBootSteps({ claim: 3, mount: 40, grow: 0, ready: 2 });

  await ctx.client.imps.create({ name: 'second', vcpus: 1, memoryMib: 256 });

  expect(ctx.logs).toSatisfyAny(
    (line: string) =>
      line.startsWith('INFO impd.imps imp=second restored boot template ') &&
      line.endsWith('; guest claim=3ms mount=40ms grow=0ms ready=2ms'),
  );
});

test('it logs the host stall that grew while a restore ran, after its guest steps', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.imps.create({ name: 'once', vcpus: 1, memoryMib: 256 });
  await ctx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });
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
  const second = ctx.client.imps.create({ name: 'second', vcpus: 1, memoryMib: 256 });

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

  await ctx.client.imps.create({ name: 'once', vcpus: 1, memoryMib: 256 });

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
  const once = ctx.client.imps.create({ name: 'once', vcpus: 1, memoryMib: 256 });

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
  await ctx.client.imps.create({ name: 'once', vcpus: 1, memoryMib: 256 });
  await ctx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });
  await ctx.templates.stop();
  await ctx.client.imps.create({ name: 'second', vcpus: 1, memoryMib: 256 });
  await ctx.imps.waitForLifecycle();

  const broken = await readBrokenInvariants(ctx, false);

  expect(ctx.fake.restores.map((restore) => restore.hostname)).toStrictEqual(['second']);
  expect(ctx.fake.boots.map((boot) => boot.hostname)).toStrictEqual(['once', 'first']);
  expect(broken).toBeEmpty();
});

test('it boots the kernel for an elastic imp even when its memory has a template', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });
  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });
  await ctx.client.imps.create({ name: 'elastic', vcpus: 1, memoryMib: 256, maxMemoryMib: 1024 });
  await ctx.client.imps.create({ name: 'plain', vcpus: 1, memoryMib: 256 });

  expect(ctx.fake.boots.map((boot) => boot.hostname)).toStrictEqual(['first', 'elastic']);
  expect(ctx.fake.restores.map((restore) => restore.hostname)).toStrictEqual(['plain']);
  expect(ctx.fake.templateBuilds).toStrictEqual([{ vcpus: 1, memoryMib: 256 }]);
});

test('it removes a template whose restore fails in it, and boots the kernel', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });
  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  ctx.fake.queue('restore', 'fail');

  const second = await ctx.client.imps.create({ name: 'second', vcpus: 1, memoryMib: 256 });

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

test('it boots no kernel beside a restored VM that survives its kill', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });
  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  ctx.fake.queue('claim', 'fail');
  ctx.fake.queue('restoreKill', 'fail');

  const creating = ctx.client.imps.create({ name: 'second', vcpus: 1, memoryMib: 256 });

  await Promise.allSettled([creating]);

  const second = await readImpByName(ctx.db, 'second');

  expect({
    state: second?.state,
    boots: ctx.fake.boots.map((boot) => boot.hostname),
  }).toStrictEqual({ state: 'error', boots: ['first'] });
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
  await ctx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });
  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });
  await ctx.client.imps.create({ name: 'second', vcpus: 1, memoryMib: 256 });

  ctx.fake.queue('parkedAgent', 'fail');

  await ctx.client.imps.create({ name: 'third', vcpus: 1, memoryMib: 256 });

  const key = buildTemplateKey(ctx.readIdentity(), { vcpus: 1, memoryMib: 256 });

  expect(ctx.fake.boots.map((boot) => boot.hostname)).toStrictEqual(['first', 'third']);

  const keys = await ctx.readTemplateKeys();

  expect(keys).not.toContain(key);
});

test('it keeps a template whose parked agent timed out while another restore of it succeeded', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });
  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  ctx.fake.queue('restore', 'hang', 'ok');
  ctx.fake.queue('parkedAgent', 'ok', 'fail');

  const slow = ctx.client.imps.create({ name: 'slow', vcpus: 1, memoryMib: 256 });

  await waitFor(() => {
    expect(ctx.fake.countHungCalls()).toBe(1);
  });

  await ctx.client.imps.create({ name: 'quick', vcpus: 1, memoryMib: 256 });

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
  await ctx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });
  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  ctx.fake.queue('claim', 'fail');

  await ctx.client.imps.create({ name: 'second', vcpus: 1, memoryMib: 256 });
  await ctx.client.imps.create({ name: 'third', vcpus: 1, memoryMib: 256 });

  expect(ctx.fake.boots.map((boot) => boot.hostname)).toStrictEqual(['first', 'second']);
  expect(ctx.fake.restores.map((restore) => restore.hostname)).toStrictEqual(['third']);
  expect(ctx.fake.templateBuilds).toHaveLength(1);
});

test('it fails a create whose clone fails before any restore', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });
  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  ctx.disk.setCloneFailing(true);

  const creating = ctx.client.imps.create({ name: 'second', vcpus: 1, memoryMib: 256 });

  expect(creating).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
  expect(ctx.fake.restorePlans).toBeEmpty();
});

test('it keeps the template through more failed clones than turn a key off', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });
  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  const aliveBefore = ctx.fake.alive.size;

  ctx.disk.setCloneFailing(true);

  const secondFailure = await ctx.client.imps
    .create({ name: 'second', vcpus: 1, memoryMib: 256 })
    .then(
      () => null,
      (error: unknown) => error,
    );

  const thirdFailure = await ctx.client.imps
    .create({ name: 'third', vcpus: 1, memoryMib: 256 })
    .then(
      () => null,
      (error: unknown) => error,
    );

  const fourthFailure = await ctx.client.imps
    .create({ name: 'fourth', vcpus: 1, memoryMib: 256 })
    .then(
      () => null,
      (error: unknown) => error,
    );

  const second = await readImpByName(ctx.db, 'second');
  const third = await readImpByName(ctx.db, 'third');
  const fourth = await readImpByName(ctx.db, 'fourth');

  const plansAfterFailures = [...ctx.fake.restorePlans];

  ctx.disk.setCloneFailing(false);

  await ctx.client.imps.create({ name: 'fifth', vcpus: 1, memoryMib: 256 });

  const key = buildTemplateKey(ctx.readIdentity(), { vcpus: 1, memoryMib: 256 });

  expect(secondFailure).toMatchObject({
    code: 'INTERNAL_SERVER_ERROR',
    message: 'Internal server error',
  });

  expect(thirdFailure).toMatchObject({
    code: 'INTERNAL_SERVER_ERROR',
    message: 'Internal server error',
  });

  expect(fourthFailure).toMatchObject({
    code: 'INTERNAL_SERVER_ERROR',
    message: 'Internal server error',
  });

  expect(second?.error).toBe('clone failed: no space');
  expect(third?.error).toBe('clone failed: no space');
  expect(fourth?.error).toBe('clone failed: no space');
  expect(plansAfterFailures).toBeEmpty();
  expect(ctx.fake.alive.size).toBe(aliveBefore + 1);
  expect(ctx.fake.boots.map((boot) => boot.hostname)).toStrictEqual(['first']);

  const keys = await ctx.readTemplateKeys();

  expect(keys).toContain(key);
  expect(ctx.fake.restores.map((restore) => restore.hostname)).toStrictEqual(['fifth']);
});

test('it ends the restored VM when the grow after the clone fails, and keeps the template', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });
  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  const aliveBefore = ctx.fake.alive.size;

  ctx.disk.setCloneEmpty(true);

  const secondFailure = await ctx.client.imps
    .create({ name: 'second', vcpus: 1, memoryMib: 256 })
    .then(
      () => null,
      (error: unknown) => error,
    );

  const thirdFailure = await ctx.client.imps
    .create({ name: 'third', vcpus: 1, memoryMib: 256 })
    .then(
      () => null,
      (error: unknown) => error,
    );

  const fourthFailure = await ctx.client.imps
    .create({ name: 'fourth', vcpus: 1, memoryMib: 256 })
    .then(
      () => null,
      (error: unknown) => error,
    );

  const second = await readImpByName(ctx.db, 'second');
  const third = await readImpByName(ctx.db, 'third');
  const fourth = await readImpByName(ctx.db, 'fourth');

  ctx.disk.setCloneEmpty(false);

  await ctx.client.imps.create({ name: 'fifth', vcpus: 1, memoryMib: 256 });

  const key = buildTemplateKey(ctx.readIdentity(), { vcpus: 1, memoryMib: 256 });

  expect(secondFailure).toMatchObject({
    code: 'INTERNAL_SERVER_ERROR',
    message: 'Internal server error',
  });

  expect(thirdFailure).toMatchObject({
    code: 'INTERNAL_SERVER_ERROR',
    message: 'Internal server error',
  });

  expect(fourthFailure).toMatchObject({
    code: 'INTERNAL_SERVER_ERROR',
    message: 'Internal server error',
  });

  invariant(second);
  invariant(third);
  invariant(fourth);

  expect(second.error).toBe(
    `ENOENT: no such file or directory, stat '${join(ctx.dataDir, 'imps', second.id, 'disk.ext4')}'`,
  );

  expect(third.error).toBe(
    `ENOENT: no such file or directory, stat '${join(ctx.dataDir, 'imps', third.id, 'disk.ext4')}'`,
  );

  expect(fourth.error).toBe(
    `ENOENT: no such file or directory, stat '${join(ctx.dataDir, 'imps', fourth.id, 'disk.ext4')}'`,
  );

  expect(ctx.fake.restorePlans.map((plan) => plan.impId)).toStrictEqual([
    second.id,
    third.id,
    fourth.id,
    expect.any(String),
  ]);

  expect(ctx.fake.alive.size).toBe(aliveBefore + 1);
  expect(ctx.fake.boots.map((boot) => boot.hostname)).toStrictEqual(['first']);

  const keys = await ctx.readTemplateKeys();

  expect(keys).toContain(key);
  expect(ctx.fake.restores.map((restore) => restore.hostname)).toStrictEqual(['fifth']);
});

test('it keeps the handle of a booting VM that will not stop when the disk grow failed too', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.disk.setCloneEmpty(true);
  ctx.fake.queue('stop', 'fail');

  const creating = ctx.client.imps.create({ name: 'stuck', vcpus: 1, memoryMib: 256 });

  await Promise.allSettled([creating]);

  const stuck = await readImpByName(ctx.db, 'stuck');

  expect({ state: stuck?.state, vmId: stuck?.vmId, alive: ctx.fake.alive.size }).toStrictEqual({
    state: 'error',
    vmId: expect.any(String),
    alive: 1,
  });
});

test('it claims the identity reset an imp owes with a restore, and clears it once done', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await ctx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });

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

  await ctx.client.imps.create({ name: 'once', vcpus: 1, memoryMib: 256 });

  const created = await ctx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });

  await held.reached;

  expect(created.state).toBe('running');
});

test('it runs a jailed restore as the imp, with the template and its drive bound in', async () => {
  const ctx = await setupTest({ isJailed: true });

  await ctx.createTestImage('ubuntu');
  await ctx.client.imps.create({ name: 'once', vcpus: 1, memoryMib: 256 });
  await ctx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });
  await ctx.templates.stop();
  await ctx.client.imps.create({ name: 'second', vcpus: 1, memoryMib: 256 });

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
  await ctx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });
  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  const clone = ctx.disk.holdClone();

  const creating = ctx.client.imps.create({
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
  await ctx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });
  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  const grow = ctx.disk.holdGrow();

  const creating = ctx.client.imps.create({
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
  await ctx.client.imps.create({ name: 'once', vcpus: 1, memoryMib: 256 });
  await ctx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });
  await ctx.templates.stop();

  const sleepers = ['a', 'b', 'c', 'd'];

  await Promise.all(
    sleepers.map((name) => ctx.client.imps.create({ name, vcpus: 1, memoryMib: 256 })),
  );

  await Promise.all(sleepers.map((name) => ctx.client.imps.sleep({ name })));

  ctx.fake.queue('wake', 'hang', 'hang', 'hang', 'hang');

  const wakes = sleepers.map((name) => waitForOutcome(ctx.client.imps.wake({ name }), 10_000));

  await waitFor(() => {
    expect(ctx.fake.countHungCalls()).toBe(4);
  });

  const restoresBefore = ctx.fake.restorePlans.length;

  const created = await waitForOutcome(
    ctx.client.imps.create({ name: 'fresh', vcpus: 1, memoryMib: 256 }),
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
  await ctx.client.imps.create({ name: 'once', vcpus: 1, memoryMib: 256 });
  await ctx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });
  await ctx.templates.stop();

  const sleepers = ['a', 'b', 'c', 'd'];

  await Promise.all(
    sleepers.map((name) => ctx.client.imps.create({ name, vcpus: 1, memoryMib: 256 })),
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
  await ctx.client.imps.create({ name: 'once', vcpus: 1, memoryMib: 256 });
  await ctx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });
  await ctx.templates.stop();

  const restoresBefore = ctx.fake.restorePlans.length;

  ctx.fake.queue('restore', 'hang', 'hang', 'hang', 'hang', 'hang');

  const names = ['a', 'b', 'c', 'd', 'e'];

  const creates = names.map((name) =>
    waitForOutcome(ctx.client.imps.create({ name, vcpus: 1, memoryMib: 256 }), 10_000),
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
  await ctx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });
  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  const second = await ctx.client.imps.create({ name: 'second', vcpus: 1, memoryMib: 256 });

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
  await ctx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });
  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });
  await ctx.client.imps.create({ name: 'second', vcpus: 1, memoryMib: 256 });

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
  await ctx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });
  await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });
  await ctx.client.imps.create({ name: 'second', vcpus: 1, memoryMib: 256 });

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
  await ctx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });

  const built = await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  ctx.fake.queue('restore', 'fail');

  await ctx.client.imps.create({ name: 'second', vcpus: 1, memoryMib: 256 });

  const holders = await readArtifactHolders(ctx.db, built.artifactId);

  expect(holders).toStrictEqual([]);
});

test('it lets the template go when the disk grow after its restore fails', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });

  const built = await ctx.templates.buildTemplate({ vcpus: 1, memoryMib: 256 });

  ctx.disk.setCloneEmpty(true);

  await Promise.allSettled([ctx.client.imps.create({ name: 'second', vcpus: 1, memoryMib: 256 })]);

  const holders = await readArtifactHolders(ctx.db, built.artifactId);

  expect(holders).toStrictEqual([]);
});

test.each(Array.from({ length: 10 }, (_, index) => ({ cut: index + 1 })))(
  'it settles a template restore that impd died in at write $cut with its VM stopped or committed, and keeps the template',
  async (row) => {
    const baseline = buildOperationKiller({
      stopAt: Number.MAX_SAFE_INTEGER,
      moment: 'after-commit',
    });

    const baselineCtx = await setupTest({ wrapDatabase: baseline.wrap });

    await baselineCtx.createTestImage('ubuntu');
    await baselineCtx.client.imps.create({ name: 'once', vcpus: 1, memoryMib: 256 });
    await baselineCtx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });
    await baselineCtx.templates.stop();

    const setupWrites = baseline.countWrites();

    await baselineCtx.client.imps.create({ name: 'second', vcpus: 1, memoryMib: 256 });

    const killer = buildOperationKiller({
      stopAt: setupWrites + row.cut,
      moment: 'after-commit',
    });

    const ctx = await setupTest({ wrapDatabase: killer.wrap });

    await ctx.createTestImage('ubuntu');
    await ctx.client.imps.create({ name: 'once', vcpus: 1, memoryMib: 256 });
    await ctx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });
    await ctx.templates.stop();

    void Promise.allSettled([ctx.client.imps.create({ name: 'second', vcpus: 1, memoryMib: 256 })]);

    await killer.stopped;

    await ctx.restartImpd();
    await ctx.imps.waitForLifecycle();

    const operations = await readOperationsOfKind(ctx.db, TEMPLATE_RESTORE_KIND);
    const templateKeys = await ctx.readTemplateKeys();

    expect({
      states: operations.map((operation) => operation.state),
      broken: await readBrokenInvariants(ctx, true),
      claims: ctx.fake.restores.length,
      templates: templateKeys.length,
    }).toStrictEqual({
      states: expect.toSatisfyAll((state: string) => state !== 'running' && state !== 'queued'),
      broken: [],
      claims: expect.any(Number),
      templates: 1,
    });
  },
);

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
  await ctx.client.imps.create({ name: 'one', vcpus: 1, memoryMib: 256 });
  await ctx.client.imps.create({ name: 'two', vcpus: 1, memoryMib: 256 });
  await ctx.client.imps.create({ name: 'three', vcpus: 1, memoryMib: 256 });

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
  await ctx.client.imps.create({ name: 'once', vcpus: 1, memoryMib: 256 });
  await ctx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });
  await ctx.templates.stop();
  await ctx.client.imps.create({ name: 'second', vcpus: 1, memoryMib: 256 });
  await ctx.client.imps.stop({ name: 'second' });
  await ctx.client.imps.start({ name: 'second' });

  const broken = await readBrokenInvariants(ctx, true);

  expect({
    restores: ctx.fake.restores.map((restore) => restore.hostname),
    broken,
  }).toStrictEqual({ restores: ['second', 'second'], broken: [] });
});

test.each(Array.from({ length: 8 }, (_, index) => ({ cut: index + 1 })))(
  'it settles the restore of a stopped imp that impd died in at write $cut, and a later start restores again',
  async (row) => {
    const baseline = buildOperationKiller({
      stopAt: Number.MAX_SAFE_INTEGER,
      moment: 'after-commit',
    });

    const baselineCtx = await setupTest({ wrapDatabase: baseline.wrap });

    await baselineCtx.createTestImage('ubuntu');
    await baselineCtx.client.imps.create({ name: 'once', vcpus: 1, memoryMib: 256 });
    await baselineCtx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });
    await baselineCtx.templates.stop();
    await baselineCtx.client.imps.create({ name: 'second', vcpus: 1, memoryMib: 256 });
    await baselineCtx.client.imps.stop({ name: 'second' });

    const setupWrites = baseline.countWrites();

    await baselineCtx.client.imps.start({ name: 'second' });

    const killer = buildOperationKiller({
      stopAt: setupWrites + row.cut,
      moment: 'after-commit',
    });

    const ctx = await setupTest({ wrapDatabase: killer.wrap });

    await ctx.createTestImage('ubuntu');
    await ctx.client.imps.create({ name: 'once', vcpus: 1, memoryMib: 256 });
    await ctx.client.imps.create({ name: 'first', vcpus: 1, memoryMib: 256 });
    await ctx.templates.stop();
    await ctx.client.imps.create({ name: 'second', vcpus: 1, memoryMib: 256 });
    await ctx.client.imps.stop({ name: 'second' });

    void Promise.allSettled([ctx.client.imps.start({ name: 'second' })]);

    await killer.stopped;

    await ctx.restartImpd();
    await ctx.imps.waitForLifecycle();

    const restartedBefore = ctx.fake.restores.length;

    const started = await ctx.client.imps.start({ name: 'second' }).catch(() => null);
    const imp = await readImpByName(ctx.db, 'second');
    const broken = await readBrokenInvariants(ctx, true);

    expect({
      broken,
      state: started?.state ?? imp?.state,
      restoresAfter: ctx.fake.restores.length - restartedBefore,
    }).toStrictEqual({ broken: [], state: 'running', restoresAfter: expect.any(Number) });
  },
);
