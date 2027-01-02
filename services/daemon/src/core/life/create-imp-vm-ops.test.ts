import { expect, onTestFinished, test } from 'bun:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { waitForOperation } from '@impz/client';
import { readOperation, readOperationsOfKind } from '@impz/durable';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { buildStubKernelOopsWatch } from '@impz/testing/stand-in/build-stub-kernel-oops-watch';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { StubVmError } from '@impz/testing/stand-in/vm/build-stub-vmm';
import type { VmOutcome } from '@impz/testing/stand-in/vm/build-stub-vmm';
import { ignoreRejection, isRecord, systemClock, toSettledResult, toTagged } from '@zgeoff/std';
import { updateEnv, waitFor } from '@zgeoff/testing';
import fc from 'fast-check';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import { buildNetnsRuleset } from '../../drivers/network/build-netns-ruleset';
import { ImpdError } from '../../platform/errors/impd-error';
import { stopPid } from '../../platform/process/read-stat-fields';
import { buildMockNewImp } from '../../test-utils/core/build-mock-new-imp';
import { createTestImpdPool } from '../../test-utils/core/create-test-impd-pool';
import { getStubPid } from '../../test-utils/core/get-stub-pid';
import { readBrokenInvariants } from '../../test-utils/core/read-broken-invariants';
import { waitForOutcome } from '../../test-utils/core/wait-for-outcome';
import { withNamedImp } from '../../test-utils/core/with-named-imp';
import { buildOperationKiller } from '../../test-utils/platform/build-operation-killer';
import { buildTransactionFailure } from '../../test-utils/platform/build-transaction-failure';
import { createImp } from '../../test-utils/platform/create-imp';
import { probeProcessRunning } from '../../test-utils/platform/probe-process-running';
import { readLoggedEvents } from '../../test-utils/platform/read-logged-events';
import { runWithStack } from '../../test-utils/platform/run-with-stack';
import { seedAwakeUntil } from '../../test-utils/platform/seed-awake-until';
import { seedCreatingVM } from '../../test-utils/platform/seed-creating-vm';
import { buildStubCpuCgroups } from '../../test-utils/vm/build-stub-cpu-cgroups';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { readSleepFiles } from '../../test-utils/vm/read-sleep-files';
import { readSleepMeta } from '../../test-utils/vm/read-sleep-meta';
import { seedSleepMemory } from '../../test-utils/vm/seed-sleep-memory';
import { seedSleepMeta } from '../../test-utils/vm/seed-sleep-meta';
import { sendFilesRemove, sendFilesWrite } from '../../vm/agent-client/send-files-write';
import { readGroupRecord, removeGroupRecord } from '../../vm/backends/firecracker/group-record';
import {
  removeUffdFiles,
  startUffdHandler,
} from '../../vm/backends/firecracker/start-uffd-handler';
import type { KernelOopsWatch } from '../../vm/host/create-kernel-oops-watch';
import type { PoolCap } from '../../vm/host/host-resources';
import { readVmIdentity } from '../../vm/sleep/vm-identity';
import type { ImpVmPaths } from '../../vm/storage/vm-paths';
import { parsePrefix64 } from '../drivers/network/derive-guest-ip6';
import { buildFirecrackerHandle } from '../drivers/vm/vm-handle';
import type { LoggedDatabase } from '../events/open-imp-database';
import { readTaggedArtifact } from '../files/artifacts/read-tagged-artifact';
import { writeTag } from '../files/artifacts/write-tag';
import { buildSleepTag } from '../files/build-sleep-tag';
import {
  listImps,
  readImpById,
  readImpByName,
  updateImpActivity,
  updateImpAddress,
} from '../rows/list-imps';
import { observeImpWrites } from '../rows/observe-imp-writes';
import { withImpTransaction } from '../rows/with-imp-transaction';
import { isRefused } from '../tables/refused';
import type { ImpID } from '../tables/types';
import { listSlotLeases } from './leases/list-slot-leases';
import { WAKE_KIND } from './load/wake-params';
import { REMOVE_KIND } from './remove/read-open-removals';
import { SLEEP_KIND, SleepParamsSchema } from './sleep/sleep-params';
import { BOOT_KIND } from './start/boot-params';

async function setupTest(
  options: {
    readonly runNft?: (script: string) => Promise<void>;
    readonly wrapDatabase?: (db: LoggedDatabase) => LoggedDatabase;
    readonly guest?: TestImpdOptions['guest'];
    readonly cgroups?: TestImpdOptions['cgroups'];
    readonly kernelOops?: KernelOopsWatch;

    // the hugetlb cap of each VM's cgroup, which a host with the controller has
    readonly poolCap?: PoolCap;

    // the pool pages that each VM has mapped readable
    readonly readMappedMib?: () => Promise<number>;
  } = {},
) {
  const stack = new AsyncDisposableStack();

  // In Bun, an arrow here keeps the test daemon reachable until the file ends.
  onTestFinished(stack.disposeAsync.bind(stack));

  // the host's pool of 2 MiB pages, empty until a test sizes it
  const hugePool = { totalMib: 0, freeMib: 0 };

  // the pool pages that each VM holds
  const held = { mib: 0 };

  // whether the host kernel has transparent huge pages
  const kernel = { hasTransparentHugePages: true };

  const harness = await startTestImpd(stack, {
    env: readImpEnv(),
    ...(options.guest !== undefined && { guest: options.guest }),
    ...(options.runNft !== undefined && { runNft: options.runNft }),
    ...(options.wrapDatabase !== undefined && { wrapDatabase: options.wrapDatabase }),
    ...(options.cgroups !== undefined && { cgroups: options.cgroups }),
    readHugePagePool: () => ({ ...hugePool }),
    readHugetlbMib: () => Promise.resolve(held.mib),
    ...(options.poolCap !== undefined && { poolCap: options.poolCap }),
    ...(options.readMappedMib !== undefined && { readMappedMib: options.readMappedMib }),
    boundaries: {
      imps: {
        probeTransparentHugePages: () => kernel.hasTransparentHugePages,
        ...(options.kernelOops !== undefined && { kernelOops: options.kernelOops }),
      },
    },
  });

  // the fake wake starts no page handler, so this starts the stub through
  // startUffdHandler, as a wake's start does, and the stub marks the blocks it
  // serves in the file impd hands it
  const wakeOnAHandlerThatServes = async (paths: ImpVmPaths): Promise<void> => {
    await harness.client.imps.wake({ name: 'dev' });

    removeUffdFiles(paths);

    const files = await readSleepFiles(harness, paths.impId);

    invariant(files);

    const pid = await startUffdHandler({
      spawn: Bun.spawn,
      clock: systemClock,
      handlerBin: harness.uffdHandler.path,
      paths,
      memFile: files.memFile,
      jail: null,
      cgroup: null,
    });

    const handler = new DisposableStack();

    handler.defer(() => {
      stopPid(pid);
    });

    onTestFinished(handler.dispose.bind(handler));
  };

  const awaitWarmLine = async (line: RegExp, count = 1): Promise<void> => {
    await waitFor(() => {
      expect(harness.logs.filter((entry) => line.test(entry))).toHaveLength(count);
    });
  };

  return Object.assign(harness, {
    hugePool,
    held,
    kernel,
    wakeOnAHandlerThatServes,
    awaitWarmLine,
  });
}

test('it holds a VM lost before sleep can record an undo', async () => {
  const crash: { beforeSetup?: () => void; seenAtMs: number | null } = { seenAtMs: null };
  const cgroups = buildStubCpuCgroups().cgroups;

  const ctx = await setupTest({
    cgroups: {
      ...cgroups,
      setup: (...args) => {
        crash.beforeSetup?.();

        return cgroups.setup(...args);
      },
    },
    kernelOops: buildStubKernelOopsWatch({ readOopsSeenAt: () => crash.seenAtMs }),
  });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'sequoia' });

  const running = await readImpByName(ctx.db, 'sequoia');

  invariant(running);

  const pid = getStubPid(ctx.fake, running);

  crash.beforeSetup = () => {
    delete crash.beforeSetup;
    crash.seenAtMs = ctx.now();

    ctx.fake.alive.delete(pid);
    throw new StubVmError('VM lost before recording sleep');
  };

  await expect(withNamedImp(ctx.db, 'sequoia', ctx.imps.sleepImp)).rejects.toThrow(
    'VM lost before recording sleep',
  );

  await expect(readOperationsOfKind(ctx.db, SLEEP_KIND)).resolves.toStrictEqual([]);

  await expect(readImpByName(ctx.db, 'sequoia')).resolves.toMatchObject({
    state: 'stopped',
    vmId: null,
    hasOopsHold: true,
  });
});

test('it keeps the owner and its charge when an ordinary sleep failure loses the VM group', async () => {
  const boundary: { fail?: () => never } = {};
  const stub = buildStubCpuCgroups();

  const ctx = await setupTest({
    cgroups: {
      ...stub.cgroups,
      setup: (...args) => {
        boundary.fail?.();

        return stub.cgroups.setup(...args);
      },
    },
  });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'elm', memoryMib: 512 });
  const running = await readImpById(ctx.db, created.id);

  invariant(typeof running?.vmId === 'string');

  const pid = getStubPid(ctx.fake, running);

  boundary.fail = () => {
    removeGroupRecord(buildTestVmPaths(ctx.dataDir, created.id));
    throw new StubVmError('sleep setup lost the group');
  };

  await expect(withNamedImp(ctx.db, 'elm', ctx.imps.sleepImp)).rejects.toThrow(
    'sleep setup lost the group',
  );

  const after = await readImpById(ctx.db, created.id);
  const usage = await ctx.governor.readUsage();

  expect({
    state: after?.state,
    vmID: after?.vmId,
    live: ctx.fake.alive.has(pid),
    usedMib: usage.usedMib,
  }).toStrictEqual({ state: 'error', vmID: running.vmId, live: true, usedMib: 512 });
});

test('it lets a restore waiting for admission past the governor sleeping its imp', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '1000');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '256');
  updateEnv('IMP_BOOT_RESERVE_PERCENT', '100');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const x = await createReadyImp(ctx.client, { name: 'x' });
  const first = await createReadyImp(ctx.client, { name: 'a' });
  const checkpoint = await ctx.client.checkpoints.create({ name: 'a' });

  const after = ctx.now() + 1000;

  await updateImpActivity(ctx.db, x.id, new Date(after));
  await updateImpActivity(ctx.db, first.id, new Date(after + 1000));

  const sleepGate = ctx.fake.hold('sleep');
  const admitting = createReadyImp(ctx.client, { name: 'b', memoryMib: 720 });

  await sleepGate.reached;

  const restoring = ctx.client.checkpoints.restore({ name: 'a', checkpoint: checkpoint.id });

  await waitFor(async () => {
    const halted = await readImpByName(ctx.db, 'a');

    expect(halted?.state).toBe('stopped');
  });

  sleepGate.release();

  const admitted = await waitForOutcome(admitting, 10_000);
  const restored = await waitForOutcome(restoring, 10_000);

  await ctx.imps.waitForLifecycle();

  const xAfter = await readImpByName(ctx.db, 'x');
  const aAfter = await readImpByName(ctx.db, 'a');
  const broken = await readBrokenInvariants(ctx, false);

  expect(admitted).toBe('done');
  expect(restored).toBe('done');
  expect(xAfter?.state).toBe('sleeping');
  expect(aAfter?.state).toBe('running');
  expect(broken).toBeEmpty();
});

test('it leaves an imp whose boot fails in error with no VM and no reservation', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.queue('boot', 'fail');

  const creating = createReadyImp(ctx.client, { name: 'dev' });

  await expect(creating).rejects.toMatchObject({ code: 'CREATE_FAILED' });

  const imp = await readImpByName(ctx.db, 'dev');
  const usage = await ctx.governor.readUsage();
  const broken = await readBrokenInvariants(ctx, false);

  expect(imp?.state).toBe('error');
  expect(usage).toStrictEqual({ usedMib: 0, reservedMib: 0, headroomMib: 0, priorityKeptMib: 0 });
  expect(broken).toBeEmpty();
});

test('it finds a VM that died right after its boot stopped on the next read', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.queue('boot', 'die');

  const creating = await ctx.client.imps.startCreate({ name: 'dev' });
  const created = await waitForOperation(ctx.client, creating.id);
  const before = await readBrokenInvariants(ctx, false);
  const read = await ctx.client.imps.get({ name: 'dev' });
  const after = await readBrokenInvariants(ctx, true);

  expect(created.state).toBe('succeeded');
  expect(before).toBeEmpty();
  expect(read.state).toBe('stopped');
  expect(after).toBeEmpty();
});

test('it boots an imp cold when its wake fails', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  ctx.fake.queue('wake', 'fail');

  const cold = await ctx.client.imps.wake({ name: 'dev' });

  expect(ctx.fake.wakes).toBeEmpty();
  expect(ctx.fake.boots).toHaveLength(2);
  expect(cold.state).toBe('running');
});

test('it leaves an imp in error when its wake and the cold boot after it fail', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  ctx.fake.queue('wake', 'fail');
  ctx.fake.queue('boot', 'fail');

  const waking = ctx.client.imps.wake({ name: 'dev' });

  await expect(waking).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });

  const imp = await readImpByName(ctx.db, 'dev');
  const broken = await readBrokenInvariants(ctx, false);

  expect(imp?.state).toBe('error');
  expect(broken).toBeEmpty();
});

test('it leaves an imp in error with its snapshot, and boots nothing cold, when the VM of a failed wake will not die', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  ctx.fake.queue('wake', 'fail');
  ctx.fake.queue('wakeKill', 'fail');

  await expect(ctx.client.imps.wake({ name: 'dev' })).rejects.toMatchObject({
    code: 'PARKED',
  });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(typeof imp?.vmId === 'string');

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  expect({
    state: imp.state,
    isAlive: ctx.fake.alive.has(getStubPid(ctx.fake, imp)),
    boots: ctx.fake.boots.length,
    hasSnapshot: (await readSleepMeta(ctx.db, paths.impId)) !== null,
    holdsHandle: ctx.fake.findPid(imp.vmId ?? '') === getStubPid(ctx.fake, imp),
  }).toStrictEqual({
    state: 'error',
    isAlive: true,
    boots: 1,
    hasSnapshot: true,
    holdsHandle: true,
  });
});

test('it spends the memory, and sends the imp to error, when a wake lands on another agent and its VM will not die', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  const meta = await readSleepMeta(ctx.db, paths.impId);

  invariant(meta);

  await seedSleepMeta(ctx.db, paths.impId, { ...meta, agentVersion: '0.0.1' });

  ctx.fake.queue('stop', 'fail', 'fail', 'fail');

  await expect(ctx.client.imps.wake({ name: 'dev' })).rejects.toThrow();

  const imp = await readImpByName(ctx.db, 'dev');

  expect({
    state: imp?.state,
    boots: ctx.fake.boots.length,
    isLoadable: (await readSleepMeta(ctx.db, paths.impId)) !== null,
  }).toStrictEqual({ state: 'error', boots: 1, isLoadable: false });
});

test('it drops the used snapshot when the budget refuses the cold boot after a wake that resumed', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '900');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');
  updateEnv('IMP_BOOT_RESERVE_PERCENT', '100');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const first = await createReadyImp(ctx.client, { name: 'a' });

  await ctx.client.imps.sleep({ name: 'a' });

  await createReadyImp(ctx.client, { name: 'b' });
  await createReadyImp(ctx.client, { name: 'c' });

  const heldB = await ctx.client.imps.get({ name: 'b' });

  await seedAwakeUntil(ctx.impd.tableCore, heldB.id, ctx.now() + 600_000);

  await ctx.client.imps.wake({ name: heldB.id });

  const heldC = await ctx.client.imps.get({ name: 'c' });

  await seedAwakeUntil(ctx.impd.tableCore, heldC.id, ctx.now() + 600_000);

  await ctx.client.imps.wake({ name: heldC.id });

  const paths = buildTestVmPaths(ctx.dataDir, first.id);

  const meta = await readSleepMeta(ctx.db, paths.impId);

  invariant(meta);

  await seedSleepMeta(ctx.db, paths.impId, { ...meta, agentVersion: '0.0.1' });

  ctx.advance(30_000);

  const waking = ctx.client.imps.wake({ name: 'a' });

  await expect(waking).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });

  const imp = await readImpByName(ctx.db, 'a');
  const broken = await readBrokenInvariants(ctx, false);

  expect(imp?.state).toBe('stopped');
  expect(existsSync(paths.snapshotDir)).toBeFalse();
  expect(broken).toBeEmpty();
});

test('it keeps the snapshot when the budget refuses a cold boot before anything loaded', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '900');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');
  updateEnv('IMP_BOOT_RESERVE_PERCENT', '100');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const first = await createReadyImp(ctx.client, { name: 'a' });

  await ctx.client.imps.sleep({ name: 'a' });

  await createReadyImp(ctx.client, { name: 'b' });
  await createReadyImp(ctx.client, { name: 'c' });

  const heldB = await ctx.client.imps.get({ name: 'b' });

  await seedAwakeUntil(ctx.impd.tableCore, heldB.id, ctx.now() + 600_000);

  await ctx.client.imps.wake({ name: heldB.id });

  const heldC = await ctx.client.imps.get({ name: 'c' });

  await seedAwakeUntil(ctx.impd.tableCore, heldC.id, ctx.now() + 600_000);

  await ctx.client.imps.wake({ name: heldC.id });

  ctx.advance(30_000);

  const paths = buildTestVmPaths(ctx.dataDir, first.id);

  await seedSleepMemory(ctx, paths.impId, Date.now(), {
    ...ctx.readIdentity(),
    firecrackerVersion: 'v0.1.0',
  });

  const waking = ctx.client.imps.wake({ name: 'a' });

  await expect(waking).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });

  const imp = await readImpByName(ctx.db, 'a');
  const broken = await readBrokenInvariants(ctx, false);

  expect(imp?.state).toBe('sleeping');

  const sleptMeta = await readSleepMeta(ctx.db, paths.impId);

  expect(sleptMeta).not.toBeNull();
  expect(broken).toBeEmpty();
});

test('it restores the memory on a retry after the budget refuses the cold boot of a load that never resumed', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '900');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');
  updateEnv('IMP_BOOT_RESERVE_PERCENT', '100');

  const ctx = await setupTest({ guest: {} });

  await ctx.createTestImage('ubuntu');

  const first = await createReadyImp(ctx.client, { name: 'a' });

  const ask = { id: first.id, by: 'impd' } as const;

  const text = new TextEncoder().encode('sketch');

  const before = await ctx.imps.openGuest(ask, { countAs: null, mode: 'wake' });

  await sendFilesWrite(before.dial, 'notes/draft', text);

  before.end();

  await ctx.client.imps.sleep({ name: 'a' });

  await createReadyImp(ctx.client, { name: 'b' });
  await createReadyImp(ctx.client, { name: 'c' });

  const heldB = await ctx.client.imps.get({ name: 'b' });

  await seedAwakeUntil(ctx.impd.tableCore, heldB.id, ctx.now() + 600_000);

  await ctx.client.imps.wake({ name: heldB.id });

  const heldC = await ctx.client.imps.get({ name: 'c' });

  await seedAwakeUntil(ctx.impd.tableCore, heldC.id, ctx.now() + 600_000);

  await ctx.client.imps.wake({ name: heldC.id });

  ctx.advance(30_000);

  const paths = buildTestVmPaths(ctx.dataDir, first.id);

  ctx.fake.queue('load', 'fail');

  const refused = ctx.client.imps.wake({ name: 'a' });

  await expect(refused).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });

  const afterRefusal = await readImpByName(ctx.db, 'a');

  const hasMemory = (await readSleepFiles(ctx, paths.impId)) !== null;

  const retried = await ctx.client.imps.wake({ name: 'a' });
  const after = await ctx.imps.openGuest(ask, { countAs: null, mode: 'wake' });
  const removed = await sendFilesRemove(after.dial, 'notes/draft');

  after.end();

  const afterRetry = await readImpByName(ctx.db, 'a');
  const status = await ctx.client.imps.get({ name: 'a' });
  const broken = await readBrokenInvariants(ctx, true);

  expect({ refused: afterRefusal?.state, hasMemory }).toStrictEqual({
    refused: 'sleeping',
    hasMemory: true,
  });

  expect({
    state: retried.state,
    removed,
    stored: afterRetry?.state,
    coldBootReason: status.coldBootReason,
  }).toStrictEqual({
    state: 'running',
    removed: true,
    stored: 'running',
    coldBootReason: undefined,
  });

  expect(broken).toBeEmpty();
});

test('it releases the reservation of a cold boot that fails after its admit', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await seedSleepMemory(ctx, paths.impId, Date.now(), {
    ...ctx.readIdentity(),
    firecrackerVersion: 'v0.1.0',
  });

  ctx.fake.queue('boot', 'fail');

  const waking = ctx.client.imps.wake({ name: 'dev' });

  await expect(waking).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });

  const imp = await readImpByName(ctx.db, 'dev');
  const usage = await ctx.governor.readUsage();
  const broken = await readBrokenInvariants(ctx, false);

  expect(imp?.state).toBe('error');
  expect(usage).toStrictEqual({ usedMib: 0, reservedMib: 0, headroomMib: 0, priorityKeptMib: 0 });
  expect(broken).toBeEmpty();
});

test('it keeps the VM running when its snapshot fails', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  ctx.fake.queue('sleep', 'fail');

  const sleeping = ctx.client.imps.sleep({ name: 'dev' });

  await expect(sleeping).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });

  const imp = await readImpByName(ctx.db, 'dev');
  const broken = await readBrokenInvariants(ctx, true);

  expect(imp?.state).toBe('running');
  expect(broken).toBeEmpty();
});

test('it stops the imp when its snapshot is lost after the kill', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  ctx.fake.queue('sleep', 'die');

  const sleeping = ctx.client.imps.sleep({ name: 'dev' });

  await expect(sleeping).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  const imp = await readImpByName(ctx.db, 'dev');
  const broken = await readBrokenInvariants(ctx, false);

  expect(imp?.state).toBe('stopped');
  expect(existsSync(paths.snapshotDir)).toBeFalse();
  expect(broken).toBeEmpty();
});

test('it settles imps a restarted impd finds in every state', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  for (const name of [
    'alive',
    'dead',
    'dead-fresh-snapshot',
    'dead-old-snapshot',
    'asleep',
    'asleep-lost-snapshot',
    'stopped',
    'failed',
  ]) {
    await createReadyImp(ctx.client, { name });
  }

  const image = await ctx.images.readImage('ubuntu');

  invariant(image, 'The test made the image.');

  const creatingLive = await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'creating-live',
      imageName: image.name,
      imageArtifactId: image.id,
      slot: 20,
      ip: '10.66.0.82',
    }),
  );

  const orphanPid = ctx.fake.spawnOrphan({
    paths: buildTestVmPaths(ctx.dataDir, creatingLive.id),
    vmId: 'v_orphan',
  });

  const creatingDead = await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'creating-dead',
      imageName: image.name,
      imageArtifactId: image.id,
      slot: 21,
      ip: '10.66.0.86',
    }),
  );

  await seedCreatingVM(ctx.db, creatingLive.id, 'v_orphan');
  await seedCreatingVM(ctx.db, creatingDead.id, 'v_gone');

  await ctx.client.imps.sleep({ name: 'asleep' });
  await ctx.client.imps.sleep({ name: 'asleep-lost-snapshot' });
  await ctx.client.imps.stop({ name: 'stopped' });

  ctx.fake.queue('boot', 'fail');

  await ctx.client.imps.stop({ name: 'failed' });

  const start = await toSettledResult(ctx.client.imps.start({ name: 'failed' }));
  const failed = await readImpByName(ctx.db, 'failed');

  invariant(
    failed?.error === 'boot failed: no agent' &&
      start.status === 'rejected' &&
      isRecord(start.reason) &&
      start.reason['code'] === 'INTERNAL_SERVER_ERROR',
    'The boot must fail before impd restarts.',
  );

  const dead = await readImpByName(ctx.db, 'dead');
  const deadFresh = await readImpByName(ctx.db, 'dead-fresh-snapshot');
  const deadOld = await readImpByName(ctx.db, 'dead-old-snapshot');
  const lostSnapshot = await readImpByName(ctx.db, 'asleep-lost-snapshot');

  invariant(typeof dead?.vmId === 'string');
  invariant(typeof deadFresh?.vmId === 'string');
  invariant(typeof deadOld?.vmId === 'string');
  invariant(lostSnapshot);

  ctx.fake.alive.delete(getStubPid(ctx.fake, dead));
  ctx.fake.alive.delete(getStubPid(ctx.fake, deadFresh));
  ctx.fake.alive.delete(getStubPid(ctx.fake, deadOld));

  const lastActive = deadFresh.lastActiveAt.getTime();

  await seedSleepMemory(ctx, deadFresh.id, lastActive + 1000, ctx.readIdentity());
  await seedSleepMemory(ctx, deadOld.id, lastActive - 1000, ctx.readIdentity());

  const lost = await readSleepFiles(ctx, lostSnapshot.id);

  invariant(lost);
  rmSync(lost.memFile);

  const oldImps = ctx.imps;

  await ctx.restartImpd();

  const after = await listImps(ctx.db);

  const states = Object.fromEntries(after.map((imp) => [imp.name, imp.state]));

  const broken = await readBrokenInvariants(ctx, true);

  expect(states).toStrictEqual({
    alive: 'running',
    dead: 'stopped',
    'dead-fresh-snapshot': 'sleeping',
    'dead-old-snapshot': 'stopped',
    asleep: 'sleeping',
    'asleep-lost-snapshot': 'stopped',
    stopped: 'stopped',
    failed: 'error',
    'creating-live': 'error',
    'creating-dead': 'error',
  });

  expect(ctx.fake.stops).toContainEqual({ pid: orphanPid, graceful: false });

  const stale = oldImps.listImps();

  await expect(stale).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

  expect(broken).toBeEmpty();
});

test('it starts the next impd past a creating imp whose VM will not stop', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const image = await ctx.images.readImage('ubuntu');

  invariant(image, 'The test made the image.');

  const creating = await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'stuck',
      imageName: image.name,
      imageArtifactId: image.id,
      slot: 0,
      ip: '10.66.0.2',
    }),
  );

  const pid = ctx.fake.spawnOrphan({
    paths: buildTestVmPaths(ctx.dataDir, creating.id),
    vmId: 'v_orphan',
  });

  await seedCreatingVM(ctx.db, creating.id, 'v_orphan');

  ctx.fake.queue('stop', 'fail');

  const reconciled = await waitForOutcome(ctx.restartImpd(), 10_000);
  const stuck = await readImpByName(ctx.db, 'stuck');
  const broken = await readBrokenInvariants(ctx, true);

  expect(reconciled).toBe('done');
  expect(stuck).toMatchObject({ state: 'error', vmId: 'v_orphan' });
  expect(ctx.fake.alive.has(pid)).toBeTrue();
  expect(broken).toBeEmpty();
});

test('it kills the VM of a creating imp that would not stop once a destroy lets go', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const image = await ctx.images.readImage('ubuntu');

  invariant(image, 'The test made the image.');

  const creating = await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'stuck',
      imageName: image.name,
      imageArtifactId: image.id,
      slot: 0,
      ip: '10.66.0.2',
    }),
  );

  const pid = ctx.fake.spawnOrphan({
    paths: buildTestVmPaths(ctx.dataDir, creating.id),
    vmId: 'v_orphan',
  });

  await seedCreatingVM(ctx.db, creating.id, 'v_orphan');

  ctx.fake.queue('stop', 'fail');

  await ctx.restartImpd();
  await ctx.client.imps.remove({ name: 'stuck' });

  expect(ctx.fake.alive.has(pid)).toBeFalse();
});

test('it leaves every imp asleep for the next impd when impd stops with a wake under way', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'waking' });
  await createReadyImp(ctx.client, { name: 'running' });

  await ctx.client.imps.sleep({ name: 'waking' });

  const wakeGate = ctx.fake.hold('wake');
  const waking = ctx.client.imps.wake({ name: 'waking' });

  await wakeGate.reached;

  const stopping = ctx.imps.sleepAllImps();

  wakeGate.release();

  const woke = await waitForOutcome(waking, 10_000);
  const stopped = await waitForOutcome(stopping, 10_000);

  await ctx.restartImpd();

  const after = await listImps(ctx.db);
  const broken = await readBrokenInvariants(ctx, true);

  expect(woke).toBe('done');
  expect(stopped).toBe('done');
  expect(after.map((imp) => imp.state)).toStrictEqual(['sleeping', 'sleeping']);
  expect(ctx.fake.alive.size).toBe(0);
  expect(broken).toBeEmpty();
});

test('it refuses a wake still waiting for a wake slot when impd stops, and leaves every imp asleep', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const names = ['a', 'b', 'c', 'd', 'e'];

  await Promise.all(names.map((name) => createReadyImp(ctx.client, { name })));
  await Promise.all(names.map((name) => ctx.client.imps.sleep({ name })));

  ctx.fake.queue('wake', 'hang', 'hang', 'hang', 'hang', 'hang');

  const wakes = names.map((name) => waitForOutcome(ctx.client.imps.wake({ name }), 10_000));

  await waitFor(() => {
    expect(ctx.fake.countHungCalls()).toBe(4);
  });

  const stopping = ctx.imps.sleepAllImps();

  ctx.fake.releaseHangs();

  const woke = await Promise.all(wakes);
  const stopped = await waitForOutcome(stopping, 10_000);

  await ctx.restartImpd();

  const after = await listImps(ctx.db);
  const broken = await readBrokenInvariants(ctx, true);

  expect(woke).toIncludeSameMembers(['done', 'done', 'done', 'done', 'failed']);
  expect(stopped).toBe('done');

  expect(after.map((imp) => imp.state)).toStrictEqual([
    'sleeping',
    'sleeping',
    'sleeping',
    'sleeping',
    'sleeping',
  ]);

  expect(ctx.fake.alive.size).toBe(0);
  expect(broken).toBeEmpty();
});

test('it wakes an imp that impd stopping left asleep on the next impd', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'waking' });

  await ctx.client.imps.sleep({ name: 'waking' });

  const wakeGate = ctx.fake.hold('wake');
  const waking = ctx.client.imps.wake({ name: 'waking' });

  await wakeGate.reached;

  const stopping = ctx.imps.sleepAllImps();

  wakeGate.release();

  await Promise.all([waking, stopping]);
  await ctx.restartImpd();

  const woken = await ctx.client.imps.wake({ name: 'waking' });

  expect(woken.state).toBe('running');
});

test('it re-adopts the VM of a boot under way once impd restarting in place waited for it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.stop({ name: 'dev' });

  const bootGate = ctx.fake.hold('boot');
  const starting = ctx.client.imps.start({ name: 'dev' });

  await bootGate.reached;

  const lifecycle = (async () => {
    await ctx.imps.waitForLifecycle();

    return ctx.fake.alive.size;
  })();

  bootGate.release();

  const vmsAtWaitEnd = await lifecycle;

  await starting;

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');
  const broken = await readBrokenInvariants(ctx, true);

  expect(vmsAtWaitEnd).toBe(1);
  expect(imp?.state).toBe('running');
  expect(ctx.fake.alive.has(getStubPid(ctx.fake, imp ?? { vmId: null }))).toBeTrue();
  expect(broken).toBeEmpty();
});

test('it finishes a create on the next impd, with one VM, when impd dies mid-create', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const bootGate = ctx.fake.hold('boot');

  const creating = await ctx.client.imps.startCreate({ name: 'dev' });

  await bootGate.reached;

  // the new impd resumes the boot that the old one began, once the hold lets it
  const restarted = ctx.restartImpd();

  bootGate.release();

  await restarted;

  await waitFor(() => {
    expect(ctx.fake.countParkedCalls()).toBe(1);
  });

  await waitForOperation(ctx.client, creating.id);

  const imp = await readImpByName(ctx.db, 'dev');

  expect(ctx.fake.alive.size).toBe(1);
  expect(imp?.state).toBe('running');
});

// Building the three guests takes most of each 200 ms case. Five cases per batch keep a
// slow host inside the unit lane's time limit.
test.each([
  { part: 'random 1', seed: null },
  { part: 'random 2', seed: null },
  { part: 'random 3', seed: null },
  { part: 'stop survivor', seed: -20_447_741, path: '3' },
  { part: 'sleep crash', seed: 2_052_977_741, path: '3' },
  { part: 'restore after a failed stop', seed: 100, path: '4' },
  { part: 'restore after a refused restart', seed: 285_839_780, path: '1' },
  { part: 'restore after a silent hook', seed: 1_954_430_923, path: '2' },
  { part: 'destroy after a failed stop', seed: 1_746_392_500, path: '0' },
  { part: 'use after a parked destroy', seed: 1_498_347_993, path: '3' },
  { part: 'shutdown after a parked destroy', seed: -764_522_773, path: '2' },
])(
  'it leaves consistent records after concurrent lifecycle calls on a few imps, $part',
  async (batch) => {
    const nameArb = fc.constantFrom('a', 'b', 'c', 'd');

    const opArb = fc.oneof(
      { arbitrary: fc.record({ kind: fc.constant('hold' as const), name: nameArb }), weight: 2 },
      fc.record({
        kind: fc.constantFrom(
          'create' as const,
          'sleep' as const,
          'wake' as const,
          'start' as const,
          'stop' as const,
          'restore' as const,
          'destroy' as const,
          'crash' as const,
          'outdate' as const,
        ),
        name: nameArb,
      }),
      fc.record({ kind: fc.constantFrom('enforce' as const, 'tick' as const, 'sigterm' as const) }),
    );

    const outcomeArb: fc.Arbitrary<VmOutcome> = fc.oneof(
      { arbitrary: fc.constant('ok' as const), weight: 2 },
      { arbitrary: fc.constantFrom('fail' as const, 'die' as const, 'hang' as const), weight: 1 },
    );

    const scriptArb = fc.record({
      boot: fc.array(outcomeArb, { maxLength: 4 }),
      wake: fc.array(outcomeArb, { maxLength: 4 }),
      sleep: fc.array(outcomeArb, { maxLength: 4 }),
      stop: fc.array(outcomeArb, { maxLength: 4 }),
      agentReady: fc.array(outcomeArb, { maxLength: 4 }),
    });

    const poolStack = new AsyncDisposableStack();

    onTestFinished(() => poolStack.disposeAsync());

    // Restore reads the imp's checkpoints inside its turn just before checking for a survivor.
    // Waiting for the client response would let the next hold replace the VM first.
    const inspectRestore = new AsyncLocalStorage<() => Promise<void>>();
    const lookups = new WeakMap<object, () => Promise<void>>();

    const pool = createTestImpdPool(poolStack, {
      impd: {
        guest: {},
        wrapDatabase: (db) =>
          Object.assign(
            db.withPlugin({
              transformQuery: (args) => {
                const inspect = inspectRestore.getStore();

                if (
                  inspect !== undefined &&
                  args.node.kind === 'SelectQueryNode' &&
                  JSON.stringify(args.node).includes('"checkpoints:%"')
                ) {
                  lookups.set(args.queryId, inspect);
                }

                return args.node;
              },
              transformResult: async (args) => {
                const inspect = lookups.get(args.queryId);

                if (inspect && args.result.rows.length > 0) {
                  await inspect();
                }

                return args.result;
              },
            }),
            { log: db.log },
          ),
        env: {
          IMP_RAM_BUDGET_MIB: '900',
          IMP_DEFAULT_MEMORY_MIB: '512',
          IMP_BOOT_RESERVE_PERCENT: '80',
          IMP_WAKE_RESERVE_MIB: '410',
        },
      },
      prepareImpd: async (impd) => {
        await impd.createTestImage('ubuntu');
      },
    });

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(opArb, { minLength: 4, maxLength: 16 }),
        scriptArb,

        (scheduler, ops, script) => {
          const governorSleeps: Promise<{ readonly name: string; readonly held: boolean }>[] = [];

          return pool.withImpd(
            (lease) =>
              runWithStack(async (stack) => {
                const ctx = lease.ctx;
                const client = ctx.client;

                await createReadyImp(client, { name: 'c' });

                await client.checkpoints.create({ name: 'c', label: 'base' });
                await client.imps.sleep({ name: 'c' });

                await createReadyImp(client, { name: 'a' });

                await client.checkpoints.create({ name: 'a', label: 'base' });

                await createReadyImp(client, { name: 'b' });

                await client.checkpoints.create({ name: 'b', label: 'base' });

                const crashed = new Map<string, string>();

                const head = await ctx.db.log.readHead();

                ctx.fake.queue('boot', ...script.boot);
                ctx.fake.queue('wake', ...script.wake);
                ctx.fake.queue('sleep', ...script.sleep);
                ctx.fake.queue('stop', ...script.stop);
                ctx.fake.queue('agentReady', ...script.agentReady);

                const prepared = await listImps(ctx.db);

                const disks = new Map(
                  prepared.map((imp) => [imp.name, buildTestVmPaths(ctx.dataDir, imp.id)]),
                );

                const owners = new Map<string, { impId: string; pid: number; inode: number }>();

                ctx.fake.setPace((step) => {
                  if (step === 'stop') {
                    for (const paths of disks.values()) {
                      const group = readGroupRecord(paths);

                      if (group?.vmm && !owners.has(group.vmId)) {
                        owners.set(group.vmId, {
                          impId: group.impId,
                          pid: group.vmm.pid,
                          inode: statSync(paths.disk).ino,
                        });
                      }
                    }
                  }

                  return scheduler.schedule(Promise.resolve());
                });

                const runOp = async (op: (typeof ops)[number]): Promise<void> => {
                  await match(op)
                    .returnType<unknown>()
                    .with({ kind: 'create' }, (create) =>
                      createReadyImp(client, { name: create.name }),
                    )
                    .with({ kind: 'sleep' }, (sleep) => client.imps.sleep({ name: sleep.name }))
                    .with({ kind: 'wake' }, (wake) => client.imps.wake({ name: wake.name }))
                    .with({ kind: 'start' }, (start) => client.imps.start({ name: start.name }))
                    .with({ kind: 'stop' }, (stop) => client.imps.stop({ name: stop.name }))
                    .with({ kind: 'restore' }, (restore) =>
                      client.checkpoints.restore({ name: restore.name, checkpoint: 'base' }),
                    )
                    .with({ kind: 'hold' }, async (hold) => {
                      const imp = await client.imps.get({ name: hold.name });

                      const core = ctx.impd.tableCore;

                      const written = await core.transact((trx) =>
                        core.imps.writeImp(
                          trx,
                          { id: toTagged<ImpID>(imp.id), by: 'impd' },
                          {
                            awakeUntilMs: ctx.now() + 30_000,
                          },
                        ),
                      );

                      if (isRefused(written)) {
                        throw new ImpdError(written.code, written);
                      }

                      await client.imps.wake({ name: imp.id });
                    })
                    .with({ kind: 'destroy' }, (destroy) =>
                      client.imps.remove({ name: destroy.name }),
                    )
                    .with({ kind: 'crash' }, async (crash) => {
                      const imp = await readImpByName(ctx.db, crash.name);

                      if (
                        imp &&
                        imp.vmId !== null &&
                        ctx.fake.alive.delete(getStubPid(ctx.fake, imp))
                      ) {
                        // No await between deleting the PID and reading the step start. A crash
                        // after a sleep began cannot explain its earlier liveness observation.
                        const started = ctx.db.sqlite
                          .query(
                            "select 1 from operations where kind = 'vm.sleep' and json_extract(params,'$.vmId') = ? and started_at is not null",
                          )
                          .get(imp.vmId);

                        if (started === null) {
                          crashed.set(imp.vmId, imp.id);
                        }
                      }
                    })
                    .with({ kind: 'outdate' }, async (outdate) => {
                      const imp = await readImpByName(ctx.db, outdate.name);

                      const paths = buildTestVmPaths(ctx.dataDir, imp?.id ?? '');

                      // in one transaction, so a call running beside it cannot drop the memory
                      // between the read and the write
                      await ctx.db.transaction().execute(async (trx) => {
                        const meta = await readSleepMeta(trx, paths.impId);

                        if (meta !== null) {
                          await seedSleepMeta(trx, paths.impId, {
                            ...meta,
                            firecrackerVersion: 'v0.1.0',
                          });
                        }
                      });
                    })
                    .with({ kind: 'enforce' }, () => ctx.governor.enforce())

                    .with({ kind: 'sigterm' }, () => {
                      lease.retire();

                      return ctx.imps.sleepAllImps();
                    })
                    .with({ kind: 'tick' }, () => {
                      ctx.advance(40_000);
                    })
                    .exhaustive();
                };

                const probeFailedStop = async (name: string): Promise<boolean> => {
                  const imp = await readImpByName(ctx.db, name);

                  if (imp === undefined || imp.state !== 'error' || imp.vmId === null) {
                    return false;
                  }

                  const paths = disks.get(name);
                  const owner = owners.get(imp.vmId);
                  const pid = ctx.fake.findStartedPid(imp.vmId);

                  if (
                    !paths ||
                    owner?.impId !== imp.id ||
                    owner.pid !== pid ||
                    owner.inode !== statSync(paths.disk).ino
                  ) {
                    return false;
                  }

                  // A restart can stop the survivor before admission fails. The error row
                  // still owns the disk, even though stopping the VM removed its group.
                  const group = readGroupRecord(paths);

                  const conflict =
                    group === null
                      ? existsSync(paths.groupFile) || ctx.fake.alive.has(pid)
                      : group.impId !== imp.id || group.vmId !== imp.vmId || group.vmm?.pid !== pid;

                  if (conflict) {
                    return false;
                  }

                  const message = `could not stop: firecracker ${String(pid)} survived SIGKILL`;

                  const prior = await readLoggedEvents(ctx.db, head);

                  return (
                    imp.error === message &&
                    prior.some(
                      (event) =>
                        event.ev === 'ImpChanged' &&
                        event.reason === 'failed' &&
                        event.imp.id === imp.id &&
                        event.imp.state === 'error' &&
                        event.imp.vmId === imp.vmId &&
                        event.imp.error === message,
                    )
                  );
                };

                const all = Promise.all(
                  ops.map(async (op) => {
                    await scheduler.schedule(Promise.resolve());

                    let hadFailedStop = false;

                    const call =
                      op.kind === 'restore'
                        ? inspectRestore.run(
                            async () => {
                              hadFailedStop = await probeFailedStop(op.name);
                            },
                            () => runOp(op),
                          )
                        : runOp(op);

                    const result = await toSettledResult(call);

                    const error = result.status === 'rejected' ? result.reason : null;

                    if (!hadFailedStop) {
                      return error;
                    }

                    if (
                      error instanceof Error &&
                      'code' in error &&
                      error.code === 'VM_ALIVE' &&
                      error.message === 'Stop the surviving VM before restoring its disk.'
                    ) {
                      return null;
                    }

                    return new Error(
                      'Expected restore to refuse a disk still held after a failed stop',
                      { cause: result },
                    );
                  }),
                );

                stack.defer(async () => {
                  ctx.fake.setPace(() => Promise.resolve());
                  ctx.fake.clearQueues();
                  ctx.fake.releaseHangs();

                  await scheduler.waitIdle();

                  await all;

                  await ctx.imps.waitForLifecycle();
                });

                await waitFor(
                  async () => {
                    await scheduler.waitIdle();

                    ctx.fake.releaseHangs();

                    if (Bun.peek.status(all) === 'pending') {
                      throw new Error('a call never settled');
                    }
                  },
                  { intervalMs: 0 },
                );

                const errors = await all;

                ctx.fake.setPace(() => Promise.resolve());
                ctx.fake.clearQueues();

                await ctx.imps.waitForLifecycle();

                // A later command may already have stopped or removed the survivor. Match each
                // refusal to its committed error row and the process the stand-in failed to kill.
                const changes = await readLoggedEvents(ctx.db, head);

                const survivors = changes.flatMap((event) => {
                  if (
                    event.ev !== 'ImpChanged' ||
                    event.reason !== 'failed' ||
                    event.imp.state !== 'error' ||
                    event.imp.vmId === null
                  ) {
                    return [];
                  }

                  const pid = ctx.fake.findStartedPid(event.imp.vmId);

                  const message = [
                    'could not stop: firecracker',
                    String(pid),
                    'survived SIGKILL',
                  ].join(' ');

                  return pid !== null && event.imp.error === message
                    ? [{ name: event.imp.name, message }]
                    : [];
                });

                // A removal whose VM survives SIGKILL parks its imp until the next remove, and every
                // call on that imp until then gets the same answer. A shutdown gets it too, and names no
                // imp.
                const parkedRemovals: { name: string | null; operationId: string }[] = [];

                const unknown = errors.filter((error, index) => {
                  const op = ops[index];

                  if (
                    op !== undefined &&
                    ('name' in op || op.kind === 'sigterm') &&
                    error instanceof Error &&
                    'code' in error &&
                    error.code === 'PARKED' &&
                    'data' in error &&
                    isRecord(error.data) &&
                    typeof error.data['operationID'] === 'string'
                  ) {
                    const parked = {
                      name: 'name' in op ? op.name : null,
                      operationId: error.data['operationID'],
                    };

                    const isListed = parkedRemovals.some(
                      (removal) =>
                        removal.name === parked.name && removal.operationId === parked.operationId,
                    );

                    if (!isListed) {
                      parkedRemovals.push(parked);
                    }

                    return false;
                  }

                  if (
                    op?.kind === 'stop' &&
                    error instanceof Error &&
                    'code' in error &&
                    error.code === 'VM_ALIVE'
                  ) {
                    const matchIndex = survivors.findIndex(
                      (vm) => vm.name === op.name && vm.message === error.message,
                    );

                    if (matchIndex !== -1) {
                      survivors.splice(matchIndex, 1);

                      return false;
                    }
                  }

                  return (
                    error !== null &&
                    !(
                      typeof error === 'object' &&
                      'code' in error &&
                      [
                        'NOT_FOUND',
                        'CONFLICT',
                        'INVALID_STATE',
                        'RAM_BUDGET_EXCEEDED',
                        'INTERNAL_SERVER_ERROR',
                        'SERVICE_UNAVAILABLE',

                        // a create's operation fails with it when the scripted boot fails
                        'CREATE_FAILED',

                        // a restore's operation fails with it when the hook of its stop runs out of
                        // time, or when a scripted step fails
                        'step_failed',
                      ].includes(String(error.code))
                    )
                  );
                });

                // A tick moves the clock past the time limit of a hook that an asked stop waits on,
                // which refuses that stop.
                const realErrors = ctx.rpcFailures.filter(
                  (error) =>
                    !(error instanceof StubVmError) &&
                    !(
                      error instanceof Error && error.message === 'the hook gave no answer in 10 s'
                    ),
                );

                // A crash between the turn's liveness check and the snapshot can reach the
                // client as a failed sleep. Account for that exact VM and failure only once.
                if (realErrors.length > 0 && crashed.size > 0) {
                  const work = await readOperationsOfKind(ctx.db, SLEEP_KIND);

                  for (const sleep of work) {
                    const params = SleepParamsSchema.parse(sleep.params);
                    const message = ['VM', params.vmId, 'is no longer running'].join(' ');

                    if (
                      crashed.get(params.vmId) !== params.impId ||
                      sleep.targetId !== params.impId ||
                      sleep.state !== 'failed' ||
                      sleep.currentStep !== 'checkMemory' ||
                      sleep.error?.code !== 'step_failed' ||
                      sleep.error.message !== message
                    ) {
                      continue;
                    }

                    const stopped = changes.find(
                      (event) =>
                        event.ev === 'ImpChanged' &&
                        event.reason === 'stopped' &&
                        event.imp.id === params.impId &&
                        event.imp.state === 'stopped' &&
                        event.imp.vmId === null,
                    );

                    if (stopped?.ev !== 'ImpChanged') {
                      continue;
                    }

                    const rejected = ops.some((op, index) => {
                      const error = errors[index];

                      return (
                        op.kind === 'sleep' &&
                        op.name === stopped.imp.name &&
                        error instanceof Error &&
                        'code' in error &&
                        error.code === 'INTERNAL_SERVER_ERROR'
                      );
                    });

                    const failure = realErrors.findIndex(
                      (error) => error instanceof Error && error.message === message,
                    );

                    if (rejected && failure !== -1) {
                      realErrors.splice(failure, 1);
                      crashed.delete(params.vmId);
                    }
                  }
                }

                const sleeps = await Promise.all(governorSleeps);

                const pinnedSleeps = sleeps.filter((sleep) => sleep.held);

                const quiescent = await readBrokenInvariants(ctx, false);

                // Each parked refusal gives the removal of the imp that the call named, if it named one.
                // With the stand-in's failures cleared, the next remove resumes that removal and
                // finishes it, unless a later destroy in the batch already has.
                const strayParks: unknown[] = [];

                for (const parked of parkedRemovals) {
                  const work = await readOperation(ctx.db, parked.operationId);

                  const targetId = work?.targetId ?? null;

                  const target =
                    targetId === null ? undefined : await readImpById(ctx.db, targetId);

                  // A removal that has finished, in the batch or for an earlier refusal here, left its
                  // imp's name in the log.
                  const logged = await readLoggedEvents(ctx.db, head);

                  const removed = logged.find(
                    (event) => event.ev === 'ImpRemoved' && event.imp.id === targetId,
                  );

                  const targetName =
                    target?.name ?? (removed?.ev === 'ImpRemoved' ? removed.imp.name : null);

                  if (
                    work?.kind !== REMOVE_KIND ||
                    targetName === null ||
                    targetName !== (parked.name ?? targetName)
                  ) {
                    strayParks.push({ ...parked, work, target });
                  } else if (work.state !== 'succeeded' && target !== undefined) {
                    await client.imps.remove({ name: targetName });
                  }
                }

                // The remove must finish the parked removal itself, not a fresh one.
                const parkedEnds = await Promise.all(
                  parkedRemovals.map(async (parked) => {
                    const work = await readOperation(ctx.db, parked.operationId);

                    return {
                      operationId: parked.operationId,
                      name: parked.name,
                      state: work?.state,
                    };
                  }),
                );

                const unfinishedParks = parkedEnds.filter((parked) => parked.state !== 'succeeded');

                const records = await listImps(ctx.db);

                await client.imps.list();

                const listed = await listImps(ctx.db);

                expect(listed).toStrictEqual(records);

                await Promise.all(records.map((imp) => ctx.imps.repairImp(imp.id)));

                const repaired = await readBrokenInvariants(ctx, true);
                const afterOps = await listImps(ctx.db);

                const busy = afterOps.filter(
                  (imp) => ctx.imps.isImpBusy(imp.id) || ctx.imps.tracker.count(imp.id) > 0,
                );

                expect(unknown).toBeEmpty();
                expect(strayParks).toBeEmpty();
                expect(unfinishedParks).toBeEmpty();
                expect(realErrors).toBeEmpty();
                expect(pinnedSleeps).toBeEmpty();
                expect(quiescent).toBeEmpty();
                expect(repaired).toBeEmpty();
                expect(busy).toBeEmpty();

                await ctx.governor.enforce();

                const usage = await ctx.governor.readUsage();
                const imps = await listImps(ctx.db);

                const runningUnheld = imps.filter(
                  (imp) =>
                    imp.state === 'running' &&
                    (imp.holdUntil === null || imp.holdUntil.getTime() <= ctx.now()),
                );

                const sleepableOverBudget =
                  usage.usedMib > ctx.config.ramBudgetMib ? runningUnheld : [];

                expect(sleepableOverBudget).toBeEmpty();
              }),
            {
              onLog: (message, impd) => {
                const asleep =
                  /^impd: (?<name>\S+): asleep in \d+ms \((?:to make room for \S+|RAM over budget)\)/u.exec(
                    message,
                  );

                const name = asleep?.groups?.['name'];

                if (name !== undefined) {
                  const at = impd.now();

                  governorSleeps.push(
                    readImpByName(impd.db, name).then((imp) => ({
                      name,
                      held: (imp?.holdUntil?.getTime() ?? 0) > at,
                    })),
                  );
                }
              },
            },
          );
        },
      ),

      // Shrinking the restore replay takes over 5 s and hides the original seed behind a timeout.
      {
        numRuns: 5,
        endOnFailure: true,
        ...(batch.seed !== null && { seed: batch.seed, path: batch.path }),
      },
    );
  },
);

test('it boots a fixed imp on 2 MiB pages with huge pages on, and records them', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');

  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, {
    env: readImpEnv(),
    readHugePagePool: () => ({ totalMib: 4096, freeMib: 4096 }),
  });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256 });

  expect(ctx.fake.bootPlans.map((plan) => plan.hugePages)).toStrictEqual(['2M']);
  expect(readVmIdentity(buildTestVmPaths(ctx.dataDir, created.id))?.hugePages).toBe('2M');
});

test('it boots an imp on host pages with huge pages off, and records none', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256 });

  const identity = readVmIdentity(buildTestVmPaths(ctx.dataDir, created.id));

  invariant(identity);

  expect(ctx.fake.bootPlans.map((plan) => plan.hugePages)).toStrictEqual(['None']);
  expect(identity).not.toContainKey('hugePages');
});

test('it boots an elastic imp on transparent huge pages, records them, and asks the pool for none', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');

  // the pool is empty, so the boot passes admission only if it asks the pool for nothing
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, {
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 512,
  });

  expect(ctx.fake.bootPlans.map((plan) => plan.hugePages)).toStrictEqual(['Transparent']);
  expect(readVmIdentity(buildTestVmPaths(ctx.dataDir, created.id))?.hugePages).toBe('Transparent');
});

test('it leaves the whole pool to the next imp while an elastic imp runs on transparent huge pages', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');

  const ctx = await setupTest();

  ctx.hugePool.totalMib = 512;
  ctx.hugePool.freeMib = 512;

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'elastic', memoryMib: 256, maxMemoryMib: 512 });
  await createReadyImp(ctx.client, { name: 'fixed', memoryMib: 512 });

  expect(ctx.fake.bootPlans.map((plan) => plan.hugePages)).toStrictEqual(['Transparent', '2M']);
});

test('it boots an elastic imp on host pages on a kernel without transparent huge pages', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.kernel.hasTransparentHugePages = false;

  await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256, maxMemoryMib: 512 });

  expect(ctx.fake.bootPlans.map((plan) => plan.hugePages)).toStrictEqual(['None']);
});

test('it boots an elastic imp on host pages when IMP_ELASTIC_TRANSPARENT_HUGE_PAGES is off', async () => {
  updateEnv('IMP_ELASTIC_TRANSPARENT_HUGE_PAGES', 'off');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, {
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 512,
  });

  const identity = readVmIdentity(buildTestVmPaths(ctx.dataDir, created.id));

  invariant(identity);

  expect(ctx.fake.bootPlans.map((plan) => plan.hugePages)).toStrictEqual(['None']);
  expect(identity).not.toContainKey('hugePages');
});

test.each([
  { memoryMib: 257, maxMemoryMib: 514 },
  { memoryMib: 256, maxMemoryMib: 513 },
])(
  'it refuses an elastic imp of $memoryMib MiB with a max of $maxMemoryMib MiB at create',
  async (row) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    const creating = createReadyImp(ctx.client, {
      name: 'dev',
      memoryMib: row.memoryMib,
      maxMemoryMib: row.maxMemoryMib,
    });

    await expect(creating).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(creating).rejects.toThrow('of whole 2 MiB blocks');

    expect(ctx.fake.bootPlans).toBeEmpty();
  },
);

test('it wakes an elastic imp from a transparent boot on host pages, and records none', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, {
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 512,
  });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'dev' });

  const sleptMeta = await readSleepMeta(ctx.db, paths.impId);

  expect(sleptMeta?.hugePages).toBe('Transparent');

  await ctx.client.imps.wake({ name: 'dev' });

  const identity = readVmIdentity(paths);

  invariant(identity);

  expect(ctx.fake.wakePlans.map((plan) => plan.hugePages)).toStrictEqual(['None']);
  expect(identity).not.toContainKey('hugePages');
});

test('it refuses a 2M imp the huge page pool cannot hold before any VM starts', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');

  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, {
    env: readImpEnv(),
    readHugePagePool: () => ({ totalMib: 4096, freeMib: 128 }),
  });

  await ctx.createTestImage('ubuntu');

  await expect(createReadyImp(ctx.client, { name: 'dev', memoryMib: 256 })).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
    message: expect.toInclude('not enough 2 MiB pages'),
  });

  expect(ctx.fake.bootPlans).toBeEmpty();
});

test('it refuses a 2M imp the pool could hold only with the pages an awake 2M imp has yet to take', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');

  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, {
    env: readImpEnv(),
    readHugePagePool: () => ({ totalMib: 4096, freeMib: 384 }),
  });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'first', memoryMib: 256 });

  await expect(
    createReadyImp(ctx.client, { name: 'second', memoryMib: 256 }),
  ).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
    message: expect.toInclude('256 MiB requested'),
  });

  expect(ctx.fake.bootPlans).toHaveLength(1);
});

test('it wakes and creates priority imps up to their kept RAM after other imps try to fill the huge page pool', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_RAM_BUDGET_MIB', '4096');
  updateEnv('IMP_PRIORITY_RAM_MIB', '1024');
  updateEnv('IMP_PRIORITY_IMPS', 'chat-*');

  const ctx = await setupTest();

  Object.assign(ctx.hugePool, { totalMib: 2048, freeMib: 2048 });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'chat-a', memoryMib: 256 });

  await ctx.client.imps.sleep({ name: 'chat-a' });

  const attempts = await Promise.allSettled(
    ['agent-a', 'agent-b', 'agent-c', 'agent-d', 'agent-e', 'agent-f', 'agent-g', 'agent-h'].map(
      (name) => createReadyImp(ctx.client, { name, memoryMib: 256 }),
    ),
  );

  const refused = attempts.filter((attempt) => attempt.status === 'rejected');

  const usage = await ctx.governor.readUsage();

  invariant(
    attempts.length - refused.length === 4 &&
      usage.usedMib >= 1024 &&
      usage.priorityKeptMib === 1024 &&
      refused.length === 4 &&
      refused.every(
        (attempt) => isRecord(attempt.reason) && attempt.reason['code'] === 'RAM_BUDGET_EXCEEDED',
      ),
    'Four ordinary imps must fill the unreserved 1024 MiB and the pool must refuse the other four.',
  );

  const outcomes = await Promise.allSettled([
    ctx.client.imps.wake({ name: 'chat-a' }),
    createReadyImp(ctx.client, { name: 'chat-b', memoryMib: 256 }),
    createReadyImp(ctx.client, { name: 'chat-c', memoryMib: 256 }),
    createReadyImp(ctx.client, { name: 'chat-d', memoryMib: 256 }),
  ]);

  expect(outcomes.map((outcome) => outcome.status)).toStrictEqual([
    'fulfilled',
    'fulfilled',
    'fulfilled',
    'fulfilled',
  ]);
});

test('it refuses to create an imp outside the priority patterns into the pool kept for priority imps, and names that RAM', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_RAM_BUDGET_MIB', '4096');
  updateEnv('IMP_PRIORITY_RAM_MIB', '1024');
  updateEnv('IMP_PRIORITY_IMPS', 'chat-*');

  const ctx = await setupTest();

  Object.assign(ctx.hugePool, { totalMib: 2048, freeMib: 2048 });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'agent-a', memoryMib: 512 });
  await createReadyImp(ctx.client, { name: 'agent-b', memoryMib: 512 });

  await expect(
    createReadyImp(ctx.client, { name: 'agent-c', memoryMib: 256 }),
  ).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
    message:
      "not enough 2 MiB pages: 1024 of the host's 2048 MiB pool in use or promised to awake imps and 1024 MiB kept for priority imps (chat-*), 256 MiB requested",
  });
});

test('it refuses to wake an imp outside the priority patterns into the pool kept for priority imps', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_RAM_BUDGET_MIB', '4096');
  updateEnv('IMP_PRIORITY_RAM_MIB', '1024');
  updateEnv('IMP_PRIORITY_IMPS', 'chat-*');

  const ctx = await setupTest();

  Object.assign(ctx.hugePool, { totalMib: 2048, freeMib: 2048 });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'agent-a', memoryMib: 256 });

  await ctx.client.imps.sleep({ name: 'agent-a' });

  await createReadyImp(ctx.client, { name: 'agent-b', memoryMib: 512 });
  await createReadyImp(ctx.client, { name: 'agent-c', memoryMib: 512 });

  await expect(ctx.client.imps.wake({ name: 'agent-a' })).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
    message: expect.toInclude('and 1024 MiB kept for priority imps (chat-*)'),
  });
});

test('it starts an imp created under a priority name into the kept RAM again after a stop', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '2048');
  updateEnv('IMP_BOOT_RESERVE_PERCENT', '100');
  updateEnv('IMP_PRIORITY_RAM_MIB', '512');
  updateEnv('IMP_PRIORITY_IMPS', 'chat-*');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.impd.imps.createImp({ name: 'build-a', memoryMib: 512, priorityName: 'chat-notes' });

  await withNamedImp(ctx.db, 'build-a', ctx.imps.stopImp);
  await createReadyImp(ctx.client, { name: 'agent-a', memoryMib: 768 });
  await createReadyImp(ctx.client, { name: 'agent-b', memoryMib: 768 });

  const heldAgentA = await ctx.client.imps.get({ name: 'agent-a' });

  await seedAwakeUntil(ctx.impd.tableCore, heldAgentA.id, ctx.now() + 600_000);

  await ctx.client.imps.wake({ name: heldAgentA.id });

  const heldAgentB = await ctx.client.imps.get({ name: 'agent-b' });

  await seedAwakeUntil(ctx.impd.tableCore, heldAgentB.id, ctx.now() + 600_000);

  await ctx.client.imps.wake({ name: heldAgentB.id });

  const started = await withNamedImp(ctx.db, 'build-a', ctx.imps.startImp);

  expect(started.state).toBe('running');
});

test('it wakes an imp created under a priority name into the kept RAM', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '2048');
  updateEnv('IMP_BOOT_RESERVE_PERCENT', '100');
  updateEnv('IMP_PRIORITY_RAM_MIB', '512');
  updateEnv('IMP_PRIORITY_IMPS', 'chat-*');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.impd.imps.createImp({ name: 'build-a', memoryMib: 512, priorityName: 'chat-notes' });
  await ctx.client.imps.sleep({ name: 'build-a' });

  await createReadyImp(ctx.client, { name: 'agent-a', memoryMib: 768 });
  await createReadyImp(ctx.client, { name: 'agent-b', memoryMib: 768 });

  const heldAgentA = await ctx.client.imps.get({ name: 'agent-a' });

  await seedAwakeUntil(ctx.impd.tableCore, heldAgentA.id, ctx.now() + 600_000);

  await ctx.client.imps.wake({ name: heldAgentA.id });

  const heldAgentB = await ctx.client.imps.get({ name: 'agent-b' });

  await seedAwakeUntil(ctx.impd.tableCore, heldAgentB.id, ctx.now() + 600_000);

  await ctx.client.imps.wake({ name: heldAgentB.id });

  const woken = await ctx.client.imps.wake({ name: 'build-a' });

  expect(woken.state).toBe('running');
});

test('it refuses a 2M imp on a host container with no userfaultfd device before any VM starts', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');

  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, {
    env: readImpEnv(),
    readHugePagePool: () => ({ totalMib: 4096, freeMib: 4096 }),
    boundaries: { imps: { probeUffdDevice: () => false } },
  });

  await ctx.createTestImage('ubuntu');

  await expect(createReadyImp(ctx.client, { name: 'dev', memoryMib: 256 })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: expect.toInclude('needs /dev/userfaultfd'),
  });

  expect(ctx.fake.bootPlans).toBeEmpty();
});

test('it keeps a 2M imp asleep with its snapshot on a host container with no userfaultfd device', async () => {
  const device = { isThere: true };

  updateEnv('IMP_HUGE_PAGES', '2M');

  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, {
    env: readImpEnv(),
    readHugePagePool: () => ({ totalMib: 4096, freeMib: 4096 }),
    boundaries: { imps: { probeUffdDevice: () => device.isThere } },
  });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256 });

  await ctx.client.imps.sleep({ name: 'dev' });

  device.isThere = false;

  const waking = ctx.client.imps.wake({ name: 'dev' });

  await expect(waking).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

  const after = await readImpByName(ctx.db, 'dev');

  expect(after?.state).toBe('sleeping');

  const sleptMeta = await readSleepMeta(ctx.db, buildTestVmPaths(ctx.dataDir, created.id).impId);

  expect(sleptMeta).not.toBeNull();
  expect(ctx.fake.wakePlans).toBeEmpty();
  expect(ctx.fake.bootPlans).toHaveLength(1);
});

test('it watches the page handler of each running imp a restarted impd adopts', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256 });

  const running = await readImpByName(ctx.db, 'dev');

  invariant(running !== undefined && running.vmId !== null);

  await ctx.restartImpd();

  expect(ctx.fake.handlerWatches).toStrictEqual([
    { pid: getStubPid(ctx.fake, running), impId: running.id },
  ]);
});

test('it wakes a 2M imp through its page handler with huge pages on', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');

  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, {
    env: readImpEnv(),
    readHugePagePool: () => ({ totalMib: 4096, freeMib: 4096 }),
  });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256 });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });

  expect(ctx.fake.wakePlans.map((plan) => plan.hugePages)).toStrictEqual(['2M']);
});

test("it warms a 2M imp's memory file after its sleep when its data fills the cap, and logs the blocks it read", async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_WARM_CAP_MIB', '64');

  const ctx = await setupTest();

  ctx.hugePool.totalMib = 4096;
  ctx.hugePool.freeMib = 4096;

  ctx.uffdHandler.answerWarm({ blocks: 32 });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256 });

  await ctx.client.imps.sleep({ name: 'dev' });

  await waitFor(() => {
    expect(ctx.logs).toSatisfyAny((line: string) =>
      /^INFO impd\.imps imp=dev warmed the whole memory file in \d+ms: 32 blocks of 2 MiB$/u.test(
        line,
      ),
    );
  });

  const files = await readSleepFiles(ctx, created.id);

  invariant(files);

  const memFile = files.memFile;

  expect(ctx.uffdHandler.readWarmRuns().map((run) => [run.mode, run.memFile])).toStrictEqual([
    ['--count-data', memFile],
    ['--warm', memFile],
  ]);
});

test("it warms only the blocks a 2M imp's last wake served when its sleep kept a record of them", async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');

  const ctx = await setupTest();

  ctx.hugePool.totalMib = 4096;
  ctx.hugePool.freeMib = 4096;

  ctx.uffdHandler.answerWarm({ blocks: 7, touches: [0] });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256 });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'dev' });

  await ctx.awaitWarmLine(
    /^INFO impd\.imps imp=dev warmed the whole memory file in \d+ms: 7 blocks/u,
  );

  await ctx.wakeOnAHandlerThatServes(paths);
  await ctx.client.imps.sleep({ name: 'dev' });

  await ctx.awaitWarmLine(
    /^INFO impd\.imps imp=dev warmed 1 of 1 recorded blocks \(2 of 2 MiB\) in \d+ms$/u,
  );

  const files = await readSleepFiles(ctx, created.id);

  invariant(files);

  const memFile = files.memFile;

  expect(
    ctx.uffdHandler
      .readWarmRuns()
      .slice(2)
      .map((run) => [run.mode, run.blockList, run.memFile]),
  ).toStrictEqual([
    ['--count-blocks', paths.memTouched, memFile],
    ['--warm-blocks', paths.memTouched, memFile],
  ]);

  expect([...readFileSync(paths.memTouched)]).toStrictEqual([1, 0, 0, 0]);
});

test("it warms from the record a restarted impd finds beside a 2M imp's memory file", async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');

  const ctx = await setupTest();

  ctx.hugePool.totalMib = 4096;
  ctx.hugePool.freeMib = 4096;

  ctx.uffdHandler.answerWarm({ blocks: 7, touches: [0] });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256 });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'dev' });

  await ctx.awaitWarmLine(
    /^INFO impd\.imps imp=dev warmed the whole memory file in \d+ms: 7 blocks/u,
  );

  await ctx.wakeOnAHandlerThatServes(paths);
  await ctx.restartImpd();
  await ctx.client.imps.sleep({ name: 'dev' });

  await ctx.awaitWarmLine(
    /^INFO impd\.imps imp=dev warmed 1 of 1 recorded blocks \(2 of 2 MiB\) in \d+ms$/u,
  );

  expect(
    ctx.uffdHandler
      .readWarmRuns()
      .slice(2)
      .map((run) => run.mode),
  ).toStrictEqual(['--count-blocks', '--warm-blocks']);
});

test("it drops a 2M imp's record when a later sleep replaces the memory file with no handler run", async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');

  const ctx = await setupTest();

  ctx.hugePool.totalMib = 4096;
  ctx.hugePool.freeMib = 4096;

  ctx.uffdHandler.answerWarm({ blocks: 7, touches: [0] });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256 });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'dev' });

  await ctx.awaitWarmLine(
    /^INFO impd\.imps imp=dev warmed the whole memory file in \d+ms: 7 blocks/u,
  );

  await ctx.wakeOnAHandlerThatServes(paths);
  await ctx.client.imps.sleep({ name: 'dev' });

  await ctx.awaitWarmLine(
    /^INFO impd\.imps imp=dev warmed 1 of 1 recorded blocks \(2 of 2 MiB\) in \d+ms$/u,
  );

  await ctx.client.imps.wake({ name: 'dev' });

  // a cold boot starts no handler, and a VM start clears the last run's files
  removeUffdFiles(paths);

  await ctx.client.imps.sleep({ name: 'dev' });

  await ctx.awaitWarmLine(
    /^INFO impd\.imps imp=dev warmed the whole memory file in \d+ms: 7 blocks/u,
    2,
  );

  expect(existsSync(paths.memTouched)).toBeFalse();

  expect(
    ctx.uffdHandler
      .readWarmRuns()
      .slice(4)
      .map((run) => [run.mode, run.blockList]),
  ).toStrictEqual([
    ['--count-data', undefined],
    ['--warm', undefined],
  ]);
});

test("it stops a 2M imp's running warm of recorded blocks when the imp wakes", async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');

  const ctx = await setupTest();

  ctx.hugePool.totalMib = 4096;
  ctx.hugePool.freeMib = 4096;

  ctx.uffdHandler.answerWarm({ blocks: 7, touches: [0] });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256 });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'dev' });

  await ctx.awaitWarmLine(
    /^INFO impd\.imps imp=dev warmed the whole memory file in \d+ms: 7 blocks/u,
  );

  await ctx.wakeOnAHandlerThatServes(paths);

  ctx.uffdHandler.answerWarm({ blocks: 7, hangs: true, touches: [0] });

  await ctx.client.imps.sleep({ name: 'dev' });

  await waitFor(() => {
    expect(ctx.uffdHandler.readWarmRuns()).toHaveLength(4);
  });

  const warmPid = ctx.uffdHandler.readWarmRuns()[3]?.pid ?? 0;

  await ctx.client.imps.wake({ name: 'dev' });

  expect(probeProcessRunning(warmPid)).toBeFalse();

  expect(ctx.logs).toSatisfyAny((line: string) =>
    /^INFO impd\.imps imp=dev stopped the memory file's warm after \d+ms: the imp woke$/u.test(
      line,
    ),
  );
});

test('it warms by default the memory file of a 2M imp of 2 GiB whose data fills most of it', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');

  const ctx = await setupTest();

  ctx.hugePool.totalMib = 4096;
  ctx.hugePool.freeMib = 4096;

  ctx.uffdHandler.answerWarm({ blocks: 955 });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', memoryMib: 2048 });

  await ctx.client.imps.sleep({ name: 'dev' });

  await waitFor(() => {
    expect(ctx.logs).toSatisfyAny((line: string) =>
      /^INFO impd\.imps imp=dev warmed the whole memory file in \d+ms: 955 blocks of 2 MiB$/u.test(
        line,
      ),
    );
  });
});

test("it leaves a 2M imp's memory file cold after its sleep when its data passes the cap", async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_WARM_CAP_MIB', '64');

  const ctx = await setupTest();

  ctx.hugePool.totalMib = 4096;
  ctx.hugePool.freeMib = 4096;

  ctx.uffdHandler.answerWarm({ blocks: 33 });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256 });

  await ctx.client.imps.sleep({ name: 'dev' });

  await waitFor(() => {
    expect(ctx.logs).toContain(
      'INFO impd.imps imp=dev left the memory file cold: its 66 MiB of data pass the warm cap of 64 MiB',
    );
  });

  expect(ctx.uffdHandler.readWarmRuns().map((run) => run.mode)).toStrictEqual(['--count-data']);
});

test('it warms the memory file of no imp that slept on host pages', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');

  const ctx = await setupTest();

  ctx.hugePool.totalMib = 4096;
  ctx.hugePool.freeMib = 4096;

  await ctx.createTestImage('ubuntu');

  const elastic = await createReadyImp(ctx.client, {
    name: 'web',
    memoryMib: 256,
    maxMemoryMib: 512,
  });

  const fixed = await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256 });

  await ctx.client.imps.sleep({ name: 'web' });
  await ctx.client.imps.sleep({ name: 'dev' });

  await waitFor(() => {
    expect(ctx.logs).toSatisfyAny((line: string) =>
      line.startsWith('INFO impd.imps imp=dev warmed the whole memory file in '),
    );
  });

  const warmedFiles = new Set(ctx.uffdHandler.readWarmRuns().map((run) => run.memFile));

  const fixedFiles = await readSleepFiles(ctx, fixed.id);
  const elasticFiles = await readSleepFiles(ctx, elastic.id);

  expect(warmedFiles).toStrictEqual(new Set([fixedFiles?.memFile ?? '']));
  expect(warmedFiles).not.toContain(elasticFiles?.memFile ?? '');
});

test.each([
  ['wakes', 'the imp woke'],
  ['stops', 'the imp stopped'],
  ['is destroyed', 'the imp is destroyed'],
] as const)("it stops a 2M imp's running warm when the imp %s", async (action, reason) => {
  updateEnv('IMP_HUGE_PAGES', '2M');

  const ctx = await setupTest();

  ctx.hugePool.totalMib = 4096;
  ctx.hugePool.freeMib = 4096;

  ctx.uffdHandler.answerWarm({ blocks: 32, hangs: true });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256 });

  await ctx.client.imps.sleep({ name: 'dev' });

  await waitFor(() => {
    expect(ctx.uffdHandler.readWarmRuns()).toHaveLength(2);
  });

  await match(action)
    .with('wakes', () => ctx.client.imps.wake({ name: 'dev' }))
    .with('stops', () => ctx.client.imps.stop({ name: 'dev' }))
    .with('is destroyed', () => ctx.client.imps.remove({ name: 'dev' }))
    .exhaustive();

  const warmPid = ctx.uffdHandler.readWarmRuns()[1]?.pid ?? 0;

  expect(probeProcessRunning(warmPid)).toBeFalse();

  expect(ctx.logs).toSatisfyAny((line: string) =>
    new RegExp(
      `^INFO impd\\.imps imp=dev stopped the memory file's warm after \\d+ms: ${reason}$`,
      'u',
    ).test(line),
  );
});

test("it logs the page handler's faults, data blocks and serve time on a 2M imp's wake line", async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');

  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, {
    env: readImpEnv(),
    readHugePagePool: () => ({ totalMib: 4096, freeMib: 4096 }),
  });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256 });

  await ctx.client.imps.sleep({ name: 'dev' });

  ctx.fake.setPageHandlerStats({ faults: 214, blocks: 151, serveMs: 388 });

  await ctx.client.imps.wake({ name: 'dev' });

  expect(ctx.logs).toSatisfyAny((line: string) =>
    /^INFO impd\.imps imp=dev woke VM v_[0-9a-f]{32} in \d+ms .*; page handler faults=214 blocks=151 serve=388ms$/u.test(
      line,
    ),
  );
});

test('it logs no page handler on the wake line of an imp on host pages', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256 });

  await ctx.client.imps.sleep({ name: 'dev' });

  ctx.fake.setPageHandlerStats({ faults: 214, blocks: 151, serveMs: 388 });

  await ctx.client.imps.wake({ name: 'dev' });

  expect(ctx.logs).toSatisfyAny((line: string) =>
    /^INFO impd\.imps imp=dev woke VM v_[0-9a-f]{32} in \d+ms [^;]*$/u.test(line),
  );
});

test('it wakes a 2M imp on host pages with huge pages off, and records none', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256 });

  await ctx.client.imps.sleep({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  const meta = await readSleepMeta(ctx.db, paths.impId);

  invariant(meta);

  await seedSleepMeta(ctx.db, paths.impId, { ...meta, hugePages: '2M' });

  await ctx.client.imps.wake({ name: 'dev' });

  const identity = readVmIdentity(paths);

  invariant(identity);

  expect(ctx.fake.wakePlans.map((plan) => plan.hugePages)).toStrictEqual(['None']);
  expect(identity).not.toContainKey('hugePages');
});

test('it boots a fixed imp cold on the pool when its 4 KiB wake does not fit the RAM outside the pool', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_RAM_BUDGET_MIB', '4096');

  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, {
    env: readImpEnv(),
    readHugePagePool: () => ({ totalMib: 3968, freeMib: 3968 }),
  });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256 });

  await ctx.client.imps.sleep({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  const meta = await readSleepMeta(ctx.db, paths.impId);

  invariant(meta);

  const { hugePages: _, ...onHostPages } = meta;

  await seedSleepMeta(ctx.db, paths.impId, onHostPages);

  const woken = await ctx.client.imps.wake({ name: 'dev' });

  expect(woken.state).toBe('running');
  expect(ctx.fake.wakePlans).toBeEmpty();
  expect(ctx.fake.bootPlans.map((plan) => plan.hugePages)).toStrictEqual(['2M', '2M']);
});

test.each([
  ['an elastic imp', '2M', { memoryMib: 256, maxMemoryMib: 512 }, 512],
  ['an imp whose memory is no whole number of huge pages', '2M', { memoryMib: 257 }, 257],
  ['an imp on a host with huge pages off', 'off', { memoryMib: 256 }, 256],
])(
  'it keeps %s asleep with its snapshot, and boots it nowhere, when its wake does not fit the RAM outside the pool',
  async (_label, hugePages, shape, maxMib) => {
    updateEnv('IMP_HUGE_PAGES', hugePages);
    updateEnv('IMP_RAM_BUDGET_MIB', '4096');

    const stack = new AsyncDisposableStack();

    onTestFinished(() => stack.disposeAsync());

    const pool = { totalMib: 0, freeMib: 0 };

    const ctx = await startTestImpd(stack, {
      env: readImpEnv(),
      readHugePagePool: () => pool,
    });

    await ctx.createTestImage('ubuntu');

    const created = await createReadyImp(ctx.client, { name: 'dev', ...shape });

    await ctx.client.imps.sleep({ name: 'dev' });

    Object.assign(pool, { totalMib: 3968, freeMib: 3968 });

    await expect(ctx.client.imps.wake({ name: 'dev' })).rejects.toMatchObject({
      code: 'RAM_BUDGET_EXCEEDED',
      message: `the imp's memory, at its max (${String(maxMib)} MiB), is larger than the RAM budget outside the huge page pool (128 MiB)`,
    });

    expect(ctx.fake.wakePlans).toBeEmpty();
    expect(ctx.fake.bootPlans).toHaveLength(1);

    const sleptMeta = await readSleepMeta(ctx.db, created.id);

    expect(sleptMeta).not.toBeNull();
  },
);

test('it keeps a fixed imp asleep with its snapshot when the pool is too short for the cold boot its 4 KiB wake falls back to', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_RAM_BUDGET_MIB', '4096');

  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const pool = { totalMib: 3968, freeMib: 3968 };

  const ctx = await startTestImpd(stack, {
    env: readImpEnv(),
    readHugePagePool: () => pool,
  });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256 });

  await ctx.client.imps.sleep({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  const meta = await readSleepMeta(ctx.db, paths.impId);

  invariant(meta);

  const { hugePages: _, ...onHostPages } = meta;

  await seedSleepMeta(ctx.db, paths.impId, onHostPages);

  Object.assign(pool, { freeMib: 128 });

  await expect(ctx.client.imps.wake({ name: 'dev' })).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
    message: expect.toStartWith('not enough 2 MiB pages'),
  });

  expect(ctx.fake.wakePlans).toBeEmpty();
  expect(ctx.fake.bootPlans).toHaveLength(1);

  const sleptMeta = await readSleepMeta(ctx.db, paths.impId);

  expect(sleptMeta).not.toBeNull();
});

test('it wakes an imp on 4 KiB pages against the whole budget when the host pool has no pages', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_RAM_BUDGET_MIB', '4096');

  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, {
    env: readImpEnv(),
    readHugePagePool: () => ({ totalMib: 0, freeMib: 0 }),
  });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256, maxMemoryMib: 512 });

  await ctx.client.imps.sleep({ name: 'dev' });

  const woken = await ctx.client.imps.wake({ name: 'dev' });

  expect(woken.state).toBe('running');
  expect(ctx.fake.wakePlans).toHaveLength(1);
});

test('it wakes a host-page imp as it always has, with no huge pages asked for', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256 });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });

  expect(ctx.fake.wakePlans.map((plan) => plan.hugePages)).toStrictEqual([undefined]);
});

test('it boots a stopped imp in a namespace that translates to the address the host rules allow, after a restart onto a new IPv4 subnet', async () => {
  updateEnv('IMP_GUEST_NETNS', 'true');
  updateEnv('IMP_SUBNET', '10.66.0.0/16');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', policy: { mode: 'open', allow: [] } });
  await withNamedImp(ctx.db, 'dev', ctx.imps.stopImp);

  await ctx.restartImpd(undefined, { env: { IMP_SUBNET: '10.77.0.0/16' } });

  await withNamedImp(ctx.db, 'dev', ctx.imps.startImp);

  const imp = await readImpByName(ctx.db, 'dev');

  const plan = ctx.netnsPlans.at(-1);

  invariant(plan, 'the boot built a namespace');

  const namespace = buildNetnsRuleset(plan);
  const host = ctx.nftScripts.at(-1) ?? '';

  expect({
    ip: imp?.ip,
    bootIp: ctx.fake.bootPlans.at(-1)?.link.ip,
    namespace: namespace.match(/snat ip6? to \S+/gv),
    host: /chain slot0 \{\n\s+(?<ip4>.+)\n\s+(?<ip6>.+)\n/v.exec(host)?.slice(1),
  }).toStrictEqual({
    ip: '10.77.0.2',
    bootIp: '10.0.0.2/30',
    namespace: ['snat ip to 10.77.0.2'],
    host: ['ip saddr != 10.77.0.2 drop', 'meta nfproto ipv6 drop'],
  });
});

test('it writes the egress chain of an open imp in a namespace after its first boot on a new IPv4 subnet failed to', async () => {
  updateEnv('IMP_GUEST_NETNS', 'true');
  updateEnv('IMP_SUBNET', '10.66.0.0/16');

  const scripts: string[] = [];
  let hasFailed = false;

  const ctx = await setupTest({
    runNft: (script) => {
      if (!hasFailed && script.includes('ip saddr != 10.77.0.2 drop')) {
        hasFailed = true;

        return Promise.reject(new Error('nft refused the script'));
      }

      scripts.push(script);

      return Promise.resolve();
    },
  });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', policy: { mode: 'open', allow: [] } });
  await withNamedImp(ctx.db, 'dev', ctx.imps.stopImp);

  await ctx.restartImpd(undefined, { env: { IMP_SUBNET: '10.77.0.0/16' } });

  await withNamedImp(ctx.db, 'dev', ctx.imps.startImp);

  await ctx.impd.egress.runSweep();

  const imp = await readImpByName(ctx.db, 'dev');

  expect({
    hasFailed,
    ip: imp?.ip,
    host: /chain slot0 \{\n\s+(?<ip4>.+)\n/v.exec(scripts.at(-1) ?? '')?.[1],
  }).toStrictEqual({ hasFailed: true, ip: '10.77.0.2', host: 'ip saddr != 10.77.0.2 drop' });
});

test('it boots cold a sleeping imp on a host tap whose snapshot never recorded its subnet, after a restart onto a new IPv4 subnet', async () => {
  updateEnv('IMP_GUEST_NETNS', 'false');
  updateEnv('IMP_SUBNET', '10.66.0.0/16');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, {
    name: 'dev',
    policy: { mode: 'open', allow: [] },
  });

  await withNamedImp(ctx.db, 'dev', ctx.imps.sleepImp);

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  const meta = await readSleepMeta(ctx.db, paths.impId);

  invariant(meta);

  const { subnet: _, ...legacy } = meta;

  await seedSleepMeta(ctx.db, paths.impId, legacy);

  await ctx.restartImpd(undefined, { env: { IMP_SUBNET: '10.77.0.0/16' } });
  await ctx.client.imps.wake({ name: 'dev' });

  const status = await ctx.client.imps.get({ name: 'dev' });

  expect({
    reason: status.coldBootReason,
    bootIps: ctx.fake.bootPlans.map((plan) => plan.link.ip),
    ip: status.ip,
  }).toStrictEqual({
    reason: 'IMP_SUBNET changed ( → 10.77.0.0/16)',
    bootIps: ['10.66.0.2/30', '10.77.0.2/30'],
    ip: '10.77.0.2',
  });
});

test('it boots a stopped imp in a namespace that translates to the addresses the host rules allow, after a restart onto a new IPv4 subnet with IPv6 on', async () => {
  updateEnv('IMP_GUEST_NETNS', 'true');
  updateEnv('IMP_SUBNET', '10.66.0.0/16');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', policy: { mode: 'open', allow: [] } });
  await withNamedImp(ctx.db, 'dev', ctx.imps.stopImp);

  const prefix = parsePrefix64('2001:db8:77::/64');

  invariant(prefix);

  await ctx.restartImpd(undefined, {
    env: { IMP_SUBNET: '10.77.0.0/16' },
    ipv6: { prefix, nat66: true, uplink: 'eth0' },
  });

  await withNamedImp(ctx.db, 'dev', ctx.imps.startImp);

  const imp = await readImpByName(ctx.db, 'dev');

  const plan = ctx.netnsPlans.at(-1);

  invariant(plan, 'the boot built a namespace');

  const namespace = buildNetnsRuleset(plan);
  const host = ctx.nftScripts.at(-1) ?? '';

  expect({
    ip: imp?.ip,
    bootIp: ctx.fake.bootPlans.at(-1)?.link.ip,
    namespace: namespace.match(/snat ip6? to \S+/gv),
    host: /chain slot0 \{\n\s+(?<ip4>.+)\n\s+(?<ip6>.+)\n/v.exec(host)?.slice(1),
  }).toStrictEqual({
    ip: '10.77.0.2',
    bootIp: '10.0.0.2/30',
    namespace: ['snat ip to 10.77.0.2', 'snat ip6 to 2001:db8:77::a4d:2'],
    host: ['ip saddr != 10.77.0.2 drop', 'ip6 saddr != 2001:db8:77::a4d:2 drop'],
  });
});

test('it corrects the row and the host rules of a stopped imp whose namespace already holds the slot’s address, and keeps the namespace', async () => {
  updateEnv('IMP_GUEST_NETNS', 'true');
  updateEnv('IMP_SUBNET', '10.77.0.0/16');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, {
    name: 'dev',
    policy: { mode: 'open', allow: [] },
  });

  await withNamedImp(ctx.db, 'dev', ctx.imps.stopImp);

  // a crash after the lease moved to the slot's address and before the row did
  await updateImpAddress(ctx.db, created.id, '10.66.0.2');

  await ctx.restartImpd();

  const plansBefore = ctx.netnsPlans.length;

  await withNamedImp(ctx.db, 'dev', ctx.imps.startImp);

  const imp = await readImpByName(ctx.db, 'dev');

  const host = ctx.nftScripts.at(-1) ?? '';

  expect({
    ip: imp?.ip,
    plansBuilt: ctx.netnsPlans.length - plansBefore,
    host: /chain slot0 \{\n\s+(?<ip4>.+)\n/v.exec(host)?.[1],
  }).toStrictEqual({ ip: '10.77.0.2', plansBuilt: 0, host: 'ip saddr != 10.77.0.2 drop' });
});

test('it boots a stopped imp on a host tap with the address its lease and the host rules hold, after a restart onto a new IPv4 subnet', async () => {
  updateEnv('IMP_GUEST_NETNS', 'false');
  updateEnv('IMP_SUBNET', '10.66.0.0/16');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', policy: { mode: 'open', allow: [] } });
  await withNamedImp(ctx.db, 'dev', ctx.imps.stopImp);

  await ctx.restartImpd(undefined, { env: { IMP_SUBNET: '10.77.0.0/16' } });

  await withNamedImp(ctx.db, 'dev', ctx.imps.startImp);

  const imp = await readImpByName(ctx.db, 'dev');
  const leases = await listSlotLeases(ctx.db);

  const host = ctx.nftScripts.at(-1) ?? '';

  expect({
    ip: imp?.ip,
    bootIp: ctx.fake.bootPlans.at(-1)?.link.ip,
    leaseIps: leases.map((lease) => lease.outsideIp),
    host: /chain slot0 \{\n\s+(?<ip4>.+)\n/v.exec(host)?.[1],
  }).toStrictEqual({
    ip: '10.77.0.2',
    bootIp: '10.77.0.2/30',
    leaseIps: ['10.77.0.2'],
    host: 'ip saddr != 10.77.0.2 drop',
  });
});

test('it boots cold a sleeping imp on a host tap that wakes after a restart onto a new IPv4 subnet, on the slot’s new address', async () => {
  updateEnv('IMP_GUEST_NETNS', 'false');
  updateEnv('IMP_SUBNET', '10.66.0.0/16');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', policy: { mode: 'open', allow: [] } });
  await withNamedImp(ctx.db, 'dev', ctx.imps.sleepImp);

  await ctx.restartImpd(undefined, { env: { IMP_SUBNET: '10.77.0.0/16' } });
  await ctx.client.imps.wake({ name: 'dev' });

  const status = await ctx.client.imps.get({ name: 'dev' });

  const host = ctx.nftScripts.at(-1) ?? '';

  expect({
    reason: status.coldBootReason,
    bootIps: ctx.fake.bootPlans.map((plan) => plan.link.ip),
    ip: status.ip,
    host: /chain slot0 \{\n\s+(?<ip4>.+)\n/v.exec(host)?.[1],
  }).toStrictEqual({
    reason: 'IMP_SUBNET changed (10.66.0.0/16 → 10.77.0.0/16)',
    bootIps: ['10.66.0.2/30', '10.77.0.2/30'],
    ip: '10.77.0.2',
    host: 'ip saddr != 10.77.0.2 drop',
  });
});

test('it boots an elastic imp on 2 MiB pages with IMP_ELASTIC_POOL_PAGES on, and records them', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');

  const ctx = await setupTest();

  Object.assign(ctx.hugePool, { totalMib: 512, freeMib: 512 });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, {
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 512,
  });

  expect(ctx.fake.bootPlans.map((plan) => plan.hugePages)).toStrictEqual(['2M']);
  expect(readVmIdentity(buildTestVmPaths(ctx.dataDir, created.id))?.hugePages).toBe('2M');
});

test('it counts the maximum of a running elastic pool imp against the pool', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');

  const ctx = await setupTest();

  Object.assign(ctx.hugePool, { totalMib: 768, freeMib: 768 });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'elastic', memoryMib: 256, maxMemoryMib: 512 });

  await expect(createReadyImp(ctx.client, { name: 'fixed', memoryMib: 512 })).rejects.toMatchObject(
    {
      code: 'RAM_BUDGET_EXCEEDED',
      message: expect.toInclude("512 of the host's 768 MiB pool"),
    },
  );
});

test('it boots an elastic imp off a pool that cannot hold its maximum, on the pages it has with the setting off', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');

  const ctx = await setupTest();

  // room for the base, and none for the whole maximum
  Object.assign(ctx.hugePool, { totalMib: 384, freeMib: 384 });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, {
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 512,
  });

  expect(ctx.fake.bootPlans.map((plan) => plan.hugePages)).toStrictEqual(['Transparent']);
  expect(readVmIdentity(buildTestVmPaths(ctx.dataDir, created.id))?.hugePages).toBe('Transparent');

  expect(ctx.logs).toSatisfyAny((line: string) =>
    line.includes('imp=dev booting off the huge page pool: not enough 2 MiB pages'),
  );
});

test('it refuses to wake an elastic pool imp that the pool cannot hold, and keeps it asleep with its memory', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');

  const ctx = await setupTest();

  Object.assign(ctx.hugePool, { totalMib: 512, freeMib: 512 });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, {
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 512,
  });

  await ctx.client.imps.sleep({ name: 'dev' });

  ctx.hugePool.freeMib = 384;

  await expect(ctx.client.imps.wake({ name: 'dev' })).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
    message: expect.toInclude('512 MiB requested'),
  });

  expect(ctx.fake.wakePlans).toBeEmpty();
  expect(ctx.fake.bootPlans).toHaveLength(1);

  const sleptMeta = await readSleepMeta(ctx.db, created.id);

  expect(sleptMeta).not.toBeNull();
});

test('it keeps an elastic imp off the pool asleep, never booting it onto the pool, when its wake does not fit the RAM outside it', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');
  updateEnv('IMP_RAM_BUDGET_MIB', '4096');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  // the pool is empty at the boot, so the imp boots off it
  const created = await createReadyImp(ctx.client, {
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 512,
  });

  await ctx.client.imps.sleep({ name: 'dev' });

  Object.assign(ctx.hugePool, { totalMib: 3968, freeMib: 3968 });

  await expect(ctx.client.imps.wake({ name: 'dev' })).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
    message: expect.toInclude('the RAM budget outside the huge page pool'),
  });

  expect(ctx.fake.bootPlans).toHaveLength(1);

  const sleptMeta = await readSleepMeta(ctx.db, created.id);

  expect(sleptMeta).not.toBeNull();
});

test('it charges an elastic pool imp its maximum again after a restart of impd', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');

  const ctx = await setupTest();

  Object.assign(ctx.hugePool, { totalMib: 768, freeMib: 768 });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'elastic', memoryMib: 256, maxMemoryMib: 512 });

  await ctx.restartImpd();

  await expect(createReadyImp(ctx.client, { name: 'fixed', memoryMib: 512 })).rejects.toMatchObject(
    {
      message: expect.toInclude("512 of the host's 768 MiB pool"),
    },
  );
});

test('it keeps charging and waking a pool imp on the pool once IMP_ELASTIC_POOL_PAGES is turned off', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');

  const ctx = await setupTest();

  Object.assign(ctx.hugePool, { totalMib: 768, freeMib: 768 });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'elastic', memoryMib: 256, maxMemoryMib: 512 });

  await ctx.restartImpd(undefined, { env: { IMP_ELASTIC_POOL_PAGES: 'off' } });

  await expect(createReadyImp(ctx.client, { name: 'fixed', memoryMib: 512 })).rejects.toMatchObject(
    {
      code: 'RAM_BUDGET_EXCEEDED',
    },
  );

  await ctx.client.imps.sleep({ name: 'elastic' });
  await ctx.client.imps.wake({ name: 'elastic' });

  expect(ctx.fake.wakePlans.map((plan) => plan.hugePages)).toStrictEqual(['2M']);
});

test('it boots an elastic imp outside the priority patterns off the pool when its maximum would take the priority share', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');
  updateEnv('IMP_RAM_BUDGET_MIB', '4096');
  updateEnv('IMP_PRIORITY_RAM_MIB', '1024');
  updateEnv('IMP_PRIORITY_IMPS', 'chat-*');

  const ctx = await setupTest();

  // the base fits beside the share, and the maximum does not
  Object.assign(ctx.hugePool, { totalMib: 1536, freeMib: 1536 });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'agent', memoryMib: 256, maxMemoryMib: 1024 });

  expect(ctx.fake.bootPlans.map((plan) => plan.hugePages)).toStrictEqual(['Transparent']);
});

test.each([
  { kind: 'an elastic', memoryMib: 256, elasticPool: 'on' },
  { kind: 'a fixed', memoryMib: 512, elasticPool: 'off' },
])(
  'it keeps $kind pool imp asleep with its memory when the pool is short for a wake that a restart cut before its resume',
  async (row) => {
    updateEnv('IMP_HUGE_PAGES', '2M');
    updateEnv('IMP_ELASTIC_POOL_PAGES', row.elasticPool);

    // the commit that starts the resume step takes the imp's memory off its tag
    const killer = buildOperationKiller({
      stopAt: 1,
      moment: 'after-commit',
      step: { kind: WAKE_KIND, name: 'resume', state: 'running' },
    });

    const ctx = await setupTest({ wrapDatabase: killer.wrap });

    Object.assign(ctx.hugePool, { totalMib: 512, freeMib: 512 });

    await ctx.createTestImage('ubuntu');

    const created = await createReadyImp(ctx.client, {
      name: 'dev',
      memoryMib: row.memoryMib,
      maxMemoryMib: 512,
    });

    await ctx.client.imps.sleep({ name: 'dev' });

    ignoreRejection(
      ctx.client.imps.wake({ name: 'dev' }),
      'the test replaces impd during this call, and reads what the next impd finds',
    );

    await killer.stopped;

    ctx.hugePool.freeMib = 384;

    await ctx.restartImpd();

    const imp = await readImpByName(ctx.db, 'dev');
    const sleptMeta = await readSleepMeta(ctx.db, created.id);

    expect(imp?.state).toBe('sleeping');
    expect(sleptMeta).not.toBeNull();

    ctx.hugePool.freeMib = 512;

    await ctx.client.imps.wake({ name: 'dev' });

    expect(ctx.fake.bootPlans).toHaveLength(1);
  },
);

test('it counts the pool pages that a loaded VM holds once when it replays a wake that a restart cut', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');

  // the commit that starts the resume step takes the imp's memory off its tag
  const killer = buildOperationKiller({
    stopAt: 1,
    moment: 'after-commit',
    step: { kind: WAKE_KIND, name: 'resume', state: 'running' },
  });

  const ctx = await setupTest({ wrapDatabase: killer.wrap });

  Object.assign(ctx.hugePool, { totalMib: 512, freeMib: 512 });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256, maxMemoryMib: 512 });

  await ctx.client.imps.sleep({ name: 'dev' });

  ignoreRejection(
    ctx.client.imps.wake({ name: 'dev' }),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await killer.stopped;

  // the load took 128 MiB of the pool, so the pool still holds the rest of the imp's charge
  ctx.hugePool.freeMib = 384;
  ctx.held.mib = 128;

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp?.state).toBe('running');
});

test('it keeps an imp asleep with its memory when the RAM budget refuses a wake that a restart cut before its resume', async () => {
  // the commit that starts the resume step takes the imp's memory off its tag
  const killer = buildOperationKiller({
    stopAt: 1,
    moment: 'after-commit',
    step: { kind: WAKE_KIND, name: 'resume', state: 'running' },
  });

  const ctx = await setupTest({ wrapDatabase: killer.wrap });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev', memoryMib: 512 });

  await ctx.client.imps.sleep({ name: 'dev' });

  ignoreRejection(
    ctx.client.imps.wake({ name: 'dev' }),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await killer.stopped;

  await ctx.restartImpd(undefined, { env: { IMP_RAM_BUDGET_MIB: '256' } });

  const imp = await readImpByName(ctx.db, 'dev');
  const sleptMeta = await readSleepMeta(ctx.db, created.id);

  expect(imp?.state).toBe('sleeping');
  expect(sleptMeta).not.toBeNull();
});

test('it takes the memory off its tag again when a replayed wake resumes a guest whose tag a cut refusal put back', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');

  const killer = buildOperationKiller({
    stopAt: 1,
    moment: 'after-commit',
    step: { kind: WAKE_KIND, name: 'resume', state: 'running' },
  });

  const ctx = await setupTest({ wrapDatabase: killer.wrap });

  Object.assign(ctx.hugePool, { totalMib: 512, freeMib: 512 });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, {
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 512,
  });

  await ctx.client.imps.sleep({ name: 'dev' });

  const slept = await readTaggedArtifact(ctx.db, buildSleepTag(created.id));

  invariant(slept);

  ignoreRejection(
    ctx.client.imps.wake({ name: 'dev' }),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await killer.stopped;

  // what an impd leaves that dies after a refused replay put the tag back, before the step failed
  await withImpTransaction(ctx.db, (trx) => writeTag(trx, slept.id, buildSleepTag(created.id)));

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');
  const tagged = await readTaggedArtifact(ctx.db, buildSleepTag(created.id));

  expect(imp?.state).toBe('running');
  expect(tagged).toBeUndefined();
});

test('it wakes two elastic pool imps whose maximums do not both fit the pool, each charged what it has', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');

  const ctx = await setupTest({
    poolCap: { setMib: () => true, probeCapped: () => Promise.resolve(true) },
  });

  Object.assign(ctx.hugePool, { totalMib: 1024, freeMib: 1024 });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'one', memoryMib: 256, maxMemoryMib: 768 });
  await createReadyImp(ctx.client, { name: 'two', memoryMib: 256, maxMemoryMib: 768 });

  expect(ctx.fake.bootPlans.map((plan) => plan.hugePages)).toStrictEqual(['2M', '2M']);
});

test('it wakes an elastic pool imp at its base and the plugged size its snapshot saved', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');

  const ctx = await setupTest({
    poolCap: { setMib: () => true, probeCapped: () => Promise.resolve(true) },
  });

  Object.assign(ctx.hugePool, { totalMib: 768, freeMib: 768 });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256, maxMemoryMib: 768 });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });

  await expect(
    createReadyImp(ctx.client, { name: 'fixed', memoryMib: 512 }),
  ).resolves.toMatchObject({
    state: 'running',
  });
});

test('it wakes an elastic pool imp at its maximum when its snapshot saved no plugged size', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');

  const ctx = await setupTest({
    poolCap: { setMib: () => true, probeCapped: () => Promise.resolve(true) },
  });

  Object.assign(ctx.hugePool, { totalMib: 768, freeMib: 768 });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, {
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 768,
  });

  await ctx.client.imps.sleep({ name: 'dev' });

  const meta = await readSleepMeta(ctx.db, created.id);

  invariant(meta);

  const { pluggedMib: _, ...unsized } = meta;

  await seedSleepMeta(ctx.db, created.id, unsized);

  await ctx.client.imps.wake({ name: 'dev' });

  await expect(createReadyImp(ctx.client, { name: 'fixed', memoryMib: 512 })).rejects.toMatchObject(
    {
      message: expect.toInclude("768 of the host's 768 MiB pool"),
    },
  );
});

test('it charges a readable elastic pool imp what it reports again after a restart of impd', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');

  const ctx = await setupTest({
    poolCap: { setMib: () => true, probeCapped: () => Promise.resolve(true) },
  });

  Object.assign(ctx.hugePool, { totalMib: 768, freeMib: 768 });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'elastic', memoryMib: 256, maxMemoryMib: 768 });

  await ctx.restartImpd();

  await expect(
    createReadyImp(ctx.client, { name: 'fixed', memoryMib: 512 }),
  ).resolves.toMatchObject({
    state: 'running',
  });
});

test('it fails the sleep of an elastic pool imp whose full snapshot the pool has no room for, and leaves it running', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');

  const ctx = await setupTest({
    poolCap: { setMib: () => true, probeCapped: () => Promise.resolve(true) },
  });

  Object.assign(ctx.hugePool, { totalMib: 512, freeMib: 512 });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, {
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 768,
  });

  // a guest with memory plugged, whose whole region a full snapshot may read
  ctx.fake.guestMemory.set(buildTestVmPaths(ctx.dataDir, created.id).directory, {
    baseMib: 256,
    pluggedMib: 128,
    requestedMib: 128,
    usedMib: 100,
    unplugFloorMib: 128,
  });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });

  // with the memory it woke from gone from the disk, the guest has no base for a diff
  const files = await readSleepFiles(ctx, created.id);

  invariant(files);
  rmSync(files.memFile);

  await expect(ctx.client.imps.sleep({ name: 'dev' })).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
  });

  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp?.state).toBe('running');
});

test('it logs once at start that each elastic pool imp counts its maximum on a host with no hugetlb controller', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');

  const ctx = await setupTest();

  expect(ctx.logs.filter((line) => line.includes('no hugetlb cgroup controller'))).toHaveLength(1);
});

test('it wakes an imp that a restart cut, beside a running elastic pool imp counted at what it reports', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');

  // the commit that starts the resume step takes the imp's memory off its tag
  const killer = buildOperationKiller({
    stopAt: 1,
    moment: 'after-commit',
    step: { kind: WAKE_KIND, name: 'resume', state: 'running' },
  });

  const ctx = await setupTest({
    wrapDatabase: killer.wrap,
    poolCap: { setMib: () => true, probeCapped: () => Promise.resolve(true) },
  });

  // room for both bases, and none for the running imp's maximum beside another
  Object.assign(ctx.hugePool, { totalMib: 768, freeMib: 768 });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'peer', memoryMib: 256, maxMemoryMib: 768 });
  await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256, maxMemoryMib: 512 });

  await ctx.client.imps.sleep({ name: 'dev' });

  ignoreRejection(
    ctx.client.imps.wake({ name: 'dev' }),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await killer.stopped;

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp?.state).toBe('running');
});

test.each([
  { title: 'that never slept', runBefore: () => Promise.resolve() },
  {
    title: 'whose last snapshots after a wake failed',
    runBefore: async (ctx: Awaited<ReturnType<typeof setupTest>>) => {
      for (const name of ['one', 'two']) {
        await ctx.client.imps.sleep({ name });

        ctx.hugePool.freeMib = 256;

        await ctx.client.imps.wake({ name });

        ctx.hugePool.freeMib = 0;

        const snapshots = ctx.fake.snapshotTypes.length;

        ctx.fake.queue('sleep', 'fail');

        const sleep = await toSettledResult(ctx.client.imps.sleep({ name }));
        const imp = await readImpByName(ctx.db, name);

        invariant(
          sleep.status === 'rejected' &&
            isRecord(sleep.reason) &&
            sleep.reason['code'] === 'INTERNAL_SERVER_ERROR' &&
            ctx.fake.snapshotTypes.length > snapshots &&
            imp?.state === 'running',
          `The snapshot of ${name} must fail after wake and leave it running.`,
        );
      }
    },
  },
])('it sleeps a victim on a pool that grown imps $title have filled', async (row) => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');
  updateEnv('IMP_RAM_BUDGET_MIB', '1000');

  const ctx = await setupTest({
    poolCap: { setMib: () => true, probeCapped: () => Promise.resolve(true) },
  });

  Object.assign(ctx.hugePool, { totalMib: 512, freeMib: 512 });

  await ctx.createTestImage('ubuntu');

  for (const name of ['one', 'two']) {
    const created = await createReadyImp(ctx.client, { name, memoryMib: 128, maxMemoryMib: 512 });
    const imp = await readImpByName(ctx.db, name);

    invariant(typeof imp?.vmId === 'string');

    ctx.fake.guestMemory.set(buildTestVmPaths(ctx.dataDir, created.id).directory, {
      baseMib: 128,
      pluggedMib: 128,
      requestedMib: 128,
      usedMib: 100,
      unplugFloorMib: 128,
    });

    await ctx.governor.beginPoolReading(imp.vmId)({
      id: created.id,
      handle: buildFirecrackerHandle(imp.vmId),
      baseMib: 128,
      pluggedMib: 128,
      requestedMib: 128,
    });
  }

  // each guest has touched all it was charged for
  ctx.held.mib = 256;
  ctx.hugePool.freeMib = 0;

  await row.runBefore(ctx);

  // the two VMs use 600 MiB of the budget, so this admission needs one of them asleep
  await ctx.governor.admit({ vmId: 'v_x', id: 'x', name: 'x', reserveMib: 440, memoryMib: 440 });

  const imps = await listImps(ctx.db);

  expect(imps.map((imp) => imp.state).toSorted()).toStrictEqual(['running', 'sleeping']);
  expect(ctx.fake.snapshotTypes).not.toContain('Full');
});

test('it starts and recovers a cut wake beside an imp whose VM is gone and whose row still says running', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');

  const killer = buildOperationKiller({
    stopAt: 1,
    moment: 'after-commit',
    step: { kind: WAKE_KIND, name: 'resume', state: 'running' },
  });

  const ctx = await setupTest({
    wrapDatabase: killer.wrap,
    poolCap: { setMib: () => true, probeCapped: () => Promise.resolve(true) },
  });

  Object.assign(ctx.hugePool, { totalMib: 1536, freeMib: 1536 });

  await ctx.createTestImage('ubuntu');

  const gone = await createReadyImp(ctx.client, {
    name: 'gone',
    memoryMib: 256,
    maxMemoryMib: 768,
  });

  await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256, maxMemoryMib: 512 });

  await ctx.client.imps.sleep({ name: 'dev' });

  ignoreRejection(
    ctx.client.imps.wake({ name: 'dev' }),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await killer.stopped;

  // a stop that impd's exit cut after it removed the VM's group and before it wrote the row
  const old = await readImpByName(ctx.db, 'gone');

  invariant(old);

  ctx.fake.alive.delete(getStubPid(ctx.fake, old));

  removeGroupRecord(buildTestVmPaths(ctx.dataDir, gone.id));

  await ctx.restartImpd();

  const dev = await readImpByName(ctx.db, 'dev');

  expect(dev?.state).toBe('running');
});

test('it sleeps an elastic pool imp with a full snapshot on a spent pool when its plugged slots are charged already', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');

  const ctx = await setupTest({
    poolCap: { setMib: () => true, probeCapped: () => Promise.resolve(true) },
    readMappedMib: () => Promise.resolve(384),
  });

  Object.assign(ctx.hugePool, { totalMib: 384, freeMib: 384 });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, {
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 768,
  });

  ctx.fake.guestMemory.set(buildTestVmPaths(ctx.dataDir, created.id).directory, {
    baseMib: 256,
    pluggedMib: 128,
    requestedMib: 128,
    usedMib: 100,
    unplugFloorMib: 128,
  });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });

  // with the memory it woke from gone from the disk, the guest has no base for a diff
  const files = await readSleepFiles(ctx, created.id);

  invariant(files);
  rmSync(files.memFile);

  const slept = await ctx.client.imps.sleep({ name: 'dev' });

  expect({ state: slept.state, snapshots: ctx.fake.snapshotTypes }).toStrictEqual({
    state: 'sleeping',
    snapshots: ['Diff', 'Full'],
  });
});

test('it keeps the pool cap and charge of a failed wake whose VM will not die, until the parked undo ends it', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');

  const caps = new Map<string, number | null>();

  const ctx = await setupTest({
    poolCap: {
      setMib: (impId, mib) => {
        caps.set(impId, mib);

        return true;
      },
      probeCapped: () => Promise.resolve(true),
    },
  });

  Object.assign(ctx.hugePool, { totalMib: 512, freeMib: 512 });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, {
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 512,
  });

  await createReadyImp(ctx.client, { name: 'peer', memoryMib: 256, maxMemoryMib: 512 });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.sleep({ name: 'peer' });

  ctx.fake.queue('wake', 'fail');
  ctx.fake.queue('wakeKill', 'fail');

  await ctx.client.imps.wake({ name: 'dev' }).catch(() => null);

  const survivorCap = caps.get(created.id);

  // room for one guest's 256 MiB, which the survivor may still take
  ctx.hugePool.totalMib = 256;
  ctx.hugePool.freeMib = 256;

  await expect(ctx.client.imps.wake({ name: 'peer' })).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
  });

  // an impd that starts again knows no promise, and charges the survivor its maximum of 512 MiB
  await ctx.restartImpd();

  ctx.hugePool.totalMib = 512;
  ctx.hugePool.freeMib = 512;

  await expect(ctx.client.imps.wake({ name: 'peer' })).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
  });

  const survivor = await readImpByName(ctx.db, 'dev');

  invariant(survivor);

  ctx.fake.alive.delete(getStubPid(ctx.fake, survivor));
  ctx.advance(60_000);

  await waitFor(() => {
    expect(ctx.impd.governed.operations.listParked()).toStrictEqual([]);
  });

  await ctx.imps.waitForLifecycle();

  const after = await ctx.client.imps.wake({ name: 'peer' });
  const ended = await readImpByName(ctx.db, 'dev');

  expect({
    survivorCap,
    after: after.state,
    cap: caps.get(created.id),
    ended: [ended?.state, ended?.vmId],
  }).toStrictEqual({
    survivorCap: 256,
    after: 'running',
    cap: null,
    ended: ['error', null],
  });
});

test('it frees uses when the committed sleep cannot reread its artifact', async () => {
  const fault = buildTransactionFailure();

  const ctx = await setupTest({ wrapDatabase: fault.wrap });

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'scree' });

  const ask = { id: imp.id, by: 'impd' } as const;

  const guest = await ctx.imps.openGuest(ask, { mode: 'wake', countAs: 'ssh' });

  onTestFinished(guest.end);

  const gate = ctx.fake.hold('sleep');

  onTestFinished(gate.release);

  const sleeping = ctx.imps.sleepImp(ask);

  await gate.reached;

  fault.armRead('file_holds');
  gate.release();

  await expect(sleeping).rejects.toThrow('the database failed');

  const slept = await readImpByName(ctx.db, imp.name);

  expect(slept?.state).toBe('sleeping');
  expect(ctx.imps.tracker.count(imp.id)).toBe(0);
});

test('it releases a survivor after commit and replies running with only a booted event', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '768');
  updateEnv('IMP_BOOT_RESERVE_PERCENT', '100');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'spruce', memoryMib: 512 });

  ctx.fake.queue('stop', 'fail');

  const stop = await toSettledResult(ctx.client.imps.stop({ name: 'spruce' }));

  invariant(
    stop.status === 'rejected' && isRecord(stop.reason) && stop.reason['code'] === 'VM_ALIVE',
    'The VM must survive the stop.',
  );

  const previous = await readImpByName(ctx.db, 'spruce');

  invariant(typeof previous?.vmId === 'string' && previous.state === 'error');

  const pid = getStubPid(ctx.fake, previous);

  const clears: {
    readonly state: string;
    readonly error: string | null;
    readonly reservedBeforeCommit: boolean;
    readonly reservedAfterCommit: boolean;
  }[] = [];

  observeImpWrites(ctx.db, async (trx, id) => {
    const before = await readImpById(trx, id);

    return async () => {
      const after = await readImpById(trx, id);

      const reservedBeforeCommit = ctx.governor.isAdmitted(id);

      return () => {
        if (id === previous.id && before?.vmId === previous.vmId && after?.vmId === null) {
          clears.push({
            state: after.state,
            error: after.error,
            reservedBeforeCommit,
            reservedAfterCommit: ctx.governor.isAdmitted(id),
          });
        }

        return () => {};
      };
    };
  });

  const head = await ctx.db.log.readHead();
  const reply = await ctx.client.imps.start({ name: 'spruce' });
  const running = await readImpByName(ctx.db, 'spruce');
  const events = await readLoggedEvents(ctx.db, head);

  const changes = events.flatMap((event) =>
    event.ev === 'ImpChanged' && event.imp.id === created.id
      ? [{ reason: event.reason, state: event.imp.state, vmID: event.imp.vmId }]
      : [],
  );

  expect(reply).toMatchObject({
    id: created.id,
    name: 'spruce',
    image: created.image,
    memoryMib: 512,
    state: 'running',
  });

  expect(reply.error).toBeUndefined();

  invariant(typeof running?.vmId === 'string');

  expect(running.vmId).not.toBe(previous.vmId);

  expect({ alive: ctx.fake.alive.has(pid), changes }).toStrictEqual({
    alive: false,
    changes: [{ reason: 'booted', state: 'running', vmID: running.vmId }],
  });

  expect(clears).toStrictEqual([
    {
      state: 'error',
      error: previous.error,
      reservedBeforeCommit: true,
      reservedAfterCommit: false,
    },
  ]);
});

test.each([
  { failure: 'stop', stopOutcome: 'fail', hasVM: true, attemptedClear: false },
  { failure: 'commit', stopOutcome: 'ok', hasVM: false, attemptedClear: true },
] as const)(
  'it retains the old reservation when survivor restart fails at $failure',
  async (row) => {
    updateEnv('IMP_BOOT_RESERVE_PERCENT', '100');

    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    const created = await createReadyImp(ctx.client, { name: 'spruce', memoryMib: 512 });

    ctx.fake.queue('stop', 'fail');

    await expect(ctx.client.imps.stop({ name: 'spruce' })).rejects.toMatchObject({
      code: 'VM_ALIVE',
    });

    const previous = await readImpById(ctx.db, created.id);

    invariant(previous?.state === 'error' && previous.vmId !== null);

    const pid = getStubPid(ctx.fake, previous);
    const priorBoots = ctx.fake.bootPlans.length;

    const head = await ctx.db.log.readHead();

    let attemptedClear = false;

    ctx.fake.queue('stop', row.stopOutcome);

    observeImpWrites(ctx.db, async (trx, id) => {
      const before = await readImpById(trx, id);

      return async () => {
        const updated = await readImpById(trx, id);

        if (id === previous.id && before?.vmId === previous.vmId && updated?.vmId === null) {
          attemptedClear = true;
          throw new Error('survivor ownership clear rolls back');
        }

        return () => () => {};
      };
    });

    const start = await toSettledResult(ctx.client.imps.start({ name: 'spruce' }));
    const after = await readImpById(ctx.db, created.id);
    const usage = await ctx.governor.readUsage();

    expect({
      start: start.status,
      after,
      attemptedClear,
      hasVM: ctx.fake.alive.has(pid),
      hasReservation: ctx.governor.isAdmitted(created.id),
      usedMib: usage.usedMib,
      newBoots: ctx.fake.bootPlans.length - priorBoots,
      head: await ctx.db.log.readHead(),
    }).toStrictEqual({
      start: 'rejected',
      after: previous,
      attemptedClear: row.attemptedClear,
      hasVM: row.hasVM,
      hasReservation: true,
      usedMib: 512,
      newBoots: 0,
      head,
    });
  },
);

test.each([
  { budgetMib: 900, launches: 0 },
  { budgetMib: 1600, launches: 1 },
])(
  'it replays a cold launch $launches times with a $budgetMib MiB budget and running peer',
  async (row) => {
    const killer = buildOperationKiller({
      stopAt: 3,
      moment: 'after-commit',
      step: { kind: BOOT_KIND, name: 'launch', state: 'running' },
    });

    const ctx = await setupTest({ wrapDatabase: killer.wrap });

    await ctx.createTestImage('ubuntu');

    await createReadyImp(ctx.client, { name: 'peer', memoryMib: 512 });
    await createReadyImp(ctx.client, { name: 'dev', memoryMib: 768 });

    await ctx.client.imps.stop({ name: 'dev', force: true });

    const prior = ctx.fake.bootPlans.length;

    ignoreRejection(
      ctx.client.imps.start({ name: 'dev' }),
      'the test cuts the launch before it spawns',
    );

    await killer.stopped;

    await ctx.restartImpd(undefined, {
      env: { IMP_RAM_BUDGET_MIB: String(row.budgetMib), IMP_BOOT_RESERVE_PERCENT: '100' },
    });

    expect(ctx.fake.bootPlans).toHaveLength(prior + row.launches);

    const peer = await readImpByName(ctx.db, 'peer');

    expect(peer?.state).toBe('running');
  },
);

test('it clears survivor ownership quietly when a replacement is refused', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '1800');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');
  updateEnv('IMP_BOOT_RESERVE_PERCENT', '100');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'spruce' });

  await ctx.client.checkpoints.create({ name: 'spruce', label: 'saved' });

  const running = await readImpByName(ctx.db, 'spruce');

  invariant(typeof running?.vmId === 'string' && running.vmId !== '');

  const pid = getStubPid(ctx.fake, running);
  const paths = buildTestVmPaths(ctx.dataDir, running.id);
  const inode = statSync(paths.disk).ino;

  ctx.fake.queue('stop', 'fail');

  const stop = await toSettledResult(ctx.client.imps.stop({ name: 'spruce' }));
  const previous = await readImpByName(ctx.db, 'spruce');

  await createReadyImp(ctx.client, { name: 'reed' });
  await createReadyImp(ctx.client, { name: 'pine' });

  const heldReed = await ctx.client.imps.get({ name: 'reed' });

  await seedAwakeUntil(ctx.impd.tableCore, heldReed.id, ctx.now() + 600_000);

  await ctx.client.imps.wake({ name: heldReed.id });

  const heldPine = await ctx.client.imps.get({ name: 'pine' });

  await seedAwakeUntil(ctx.impd.tableCore, heldPine.id, ctx.now() + 600_000);

  await ctx.client.imps.wake({ name: heldPine.id });
  await ctx.restartImpd(undefined, { env: { IMP_RAM_BUDGET_MIB: '900' } });

  ctx.advance(30_000);

  const head = await ctx.db.log.readHead();
  const beforeUsage = await ctx.governor.readUsage();
  const start = await toSettledResult(ctx.client.imps.start({ name: 'spruce' }));
  const after = await readImpByName(ctx.db, 'spruce');
  const afterUsage = await ctx.governor.readUsage();
  const events = await readLoggedEvents(ctx.db, head);

  const changes = events.filter(
    (event) => event.ev === 'ImpChanged' && event.imp.id === running.id,
  );

  const alive = ctx.fake.alive.has(pid);
  const hasGroup = existsSync(paths.groupFile);
  const refusedInode = statSync(paths.disk).ino;

  const restore = await toSettledResult(
    ctx.client.checkpoints.restore({ name: 'spruce', checkpoint: 'saved' }),
  );

  const stopped = await readImpByName(ctx.db, 'spruce');

  expect([stop, start, restore]).toMatchObject([
    { status: 'rejected', reason: { code: 'VM_ALIVE' } },
    { status: 'rejected', reason: { code: 'RAM_BUDGET_EXCEEDED' } },
    { status: 'fulfilled' },
  ]);

  expect(previous).toMatchObject({ state: 'error', vmId: running.vmId });
  expect(after).toMatchObject({ state: 'error', error: previous?.error, vmId: null });
  expect(changes).toBeEmpty();
  expect(beforeUsage.usedMib - afterUsage.usedMib).toBe(512);
  expect(alive).toBeFalse();
  expect(hasGroup).toBeFalse();
  expect(refusedInode).toBe(inode);
  expect(stopped).toMatchObject({ state: 'stopped', vmId: null });
});

test('it leaves the replacement VM and its memory untouched on a stale OOM recovery', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'violet' });
  const before = await readImpByName(ctx.db, 'violet');
  const memory = await seedSleepMemory(ctx, created.id, 600, ctx.readIdentity());

  await ctx.imps.wakeDependencies.stopOomKilledImp(created.id, 'v_earlier');

  const after = await readImpByName(ctx.db, 'violet');
  const kept = await readTaggedArtifact(ctx.db, buildSleepTag(created.id));

  expect(after).toStrictEqual(before);
  expect(kept?.id).toBe(memory.id);
});

test('it retries OOM cleanup after the first attempt fails to read the sleep memory', async () => {
  const failure = buildTransactionFailure();

  const ctx = await setupTest({ wrapDatabase: failure.wrap });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'daisy' });
  const running = await readImpByName(ctx.db, 'daisy');

  invariant(typeof running?.vmId === 'string');

  await seedSleepMemory(ctx, created.id, 600, ctx.readIdentity());

  ctx.fake.alive.clear();
  failure.armRead('file_holds');

  const first = await toSettledResult(
    ctx.imps.wakeDependencies.stopOomKilledImp(created.id, running.vmId),
  );

  const pending = await readImpByName(ctx.db, 'daisy');

  await ctx.imps.wakeDependencies.stopOomKilledImp(created.id, running.vmId);

  const after = await readImpByName(ctx.db, 'daisy');
  const kept = await readTaggedArtifact(ctx.db, buildSleepTag(created.id));

  expect(first.status).toBe('rejected');
  expect(pending).toStrictEqual(running);

  expect(after).toMatchObject({
    state: 'stopped',
    vmId: null,
    error: 'its memory limit killed firecracker',
  });

  expect(kept).toBeUndefined();
});
