import { expect, mock, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { buildClaimToken } from '../../core/claims/build-claim-token';
import { KERNEL_OOPS_TRIGGER } from '../../core/state/constants';
import { createImpTurns } from '../../core/turns/create-imp-turns';
import { createImp, readImpById, readImpByName } from '../../platform/db/list-imps';
import {
  removeTokenRecord,
  writeTokenRecord,
} from '../../services/access/storage/list-token-records';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildMockTokenRecord } from '../../test-utils/identity/build-mock-token-record';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { buildStubDiskTools } from '../../test-utils/imps/build-stub-disk-tools';
import { getStubPid } from '../../test-utils/imps/get-stub-pid';
import { buildTransactionFailure } from '../../test-utils/platform/build-transaction-failure';
import { seedImpFact } from '../../test-utils/platform/seed-imp-fact';
import { updateImpMove } from '../../test-utils/platform/seed-move-claim';
import { seedOperation } from '../../test-utils/platform/seed-operation';
import { buildMockWakeParams } from '../../test-utils/vm/build-mock-wake-params';
import { buildStubCpuCgroups } from '../../test-utils/vm/build-stub-cpu-cgroups';
import { buildStubHostResources } from '../../test-utils/vm/build-stub-host-resources';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { readArtifactHolders } from '../../test-utils/vm/read-artifact-holders';
import { seedSleepMemory } from '../../test-utils/vm/seed-sleep-memory';
import { readGroupRecord } from '../../vm/backends/firecracker/group-record';
import { VmSurvivedError } from '../../vm/imps-contract/vm-survived-error';
import type { VmRuntime } from '../../vm/runtime/vm-runtime';
import { WAKE_KIND } from '../../vm/runtime/wake-params';
import { buildSleepTag } from '../../vm/sleep/build-sleep-tag';
import { readBootTemplates } from '../../vm/storage/artifacts/read-boot-templates';
import { readTaggedArtifact } from '../../vm/storage/artifacts/read-tagged-artifact';
import { checkLiveness } from './check-liveness';
import { createImpContext } from './imp-context';
import { NO_KERNEL_OOPS } from './kernel-oops-watch';

async function setupTest(options: TestImpdOptions = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const taintDir = mkdtempSync(join(tmpdir(), 'imp-taint-'));

  stack.defer(() => {
    rmSync(taintDir, { recursive: true, force: true });
  });

  const taintPath = join(taintDir, 'tainted');
  const bootIdPath = join(taintDir, 'boot_id');
  const kmsgPath = join(taintDir, 'kmsg');
  const procRoot = join(taintDir, 'proc');
  const pidNamespacePath = join(taintDir, 'pid');

  symlinkSync('pid:[4026531836]', pidNamespacePath);

  const harness = await startTestImpd(stack, {
    kernelFiles: { taintPath, bootIdPath, kmsgPath, pidNamespacePath },
    procRoot,
    ...options,
  });

  const createContext = (
    stopVm: VmRuntime['stopVm'],
    probeVm: VmRuntime['probeVm'] = () => Promise.resolve(false),
    kernelOops = NO_KERNEL_OOPS,
  ) => {
    const runtime: VmRuntime = {
      traits: {
        vmm: 'firecracker',
        hasDiffMemory: true,
        hasHugePages: true,
        hasJail: true,
        isRestoreStrict: false,
      },
      bootVm: () => Promise.reject(new Error('no boot')),
      setupCgroup: () => {},
      removeJail: () => Promise.resolve(),
      readWakeRefusal: () => null,
      wakeVm: () => Promise.reject(new Error('no wake')),
      readHostIdentity: () => {
        throw new Error('no host identity');
      },
      findIncompatibility: () => null,
      sleepVm: () => Promise.reject(new Error('no sleep')),
      stopVm,
      listMemoryVMs: () => Promise.resolve([]),
      adoptVms: () => Promise.resolve([]),
      readVmPhase: () => Promise.resolve('gone' as const),
      probeVm,
      dialAgent: () => ({ connect: () => Promise.reject(new Error('no dial')) }),
      probeAgent: () => Promise.resolve(false),
      readGuestUptimeMs: () => Promise.resolve(null),
      probeDiskFree: () => true,
      probeVmGone: () => true,
      growDisk: () => Promise.resolve(),
      hotplug: null,
      forks: null,
      templates: null,
    };

    return createImpContext({
      disk: harness.impd.disk,
      inners: harness.impd.forImps.inners,
      requireCheck: harness.impd.forImps.requireCheck,
      operations: harness.impd.governed.operations,
      clock: harness.clock,
      config: harness.config,
      db: harness.db,
      guestNetwork: harness.impd.imps.guestNetwork,
      taps: {
        setupTap: () => Promise.resolve(),
        removeTap: () => Promise.resolve(),
        readMac: () => null,
      },
      admission: {
        admit: () => Promise.resolve(),
        release: () => {},
        observeAdoption: () => {},
        observeSurvivor: () => {},
        stop: () => {},
        commitPool: () => Promise.resolve(),
        observeLaunch: () => {},
        hasGrant: () => false,
        endStart: () => true,
        listChargedVMs: () => [],
      },
      vms: runtime,
      readVMStart: (id, vmID) => {
        const row = readGroupRecord(buildTestVmPaths(harness.dataDir, id));

        return row?.vmId === vmID ? row.launchedAtMs : undefined;
      },
      storage: harness.storage,
      artifacts: harness.artifacts,
      identity: harness.readIdentity(),
      storageGate: harness.storageGate,
      cgroups: buildStubCpuCgroups().cgroups,
      host: buildStubHostResources(),
      probeUffdDevice: () => false,
      probeTransparentHugePages: () => true,
      growFilesystem: () => Promise.resolve(false),
      sleep: () => Promise.resolve(),
      sleepTiming: { now: () => 0, sleep: () => Promise.resolve() },
      kernelOops,
      readNetBytes: () => null,
      runCommand: () => Promise.resolve({ exitCode: 127, stdout: '', stderr: 'no command here' }),
    });
  };

  // an imp that sleeps and then loses its memory files
  const createSleepingImpWithoutMemory = async () => {
    await harness.createTestImage('ubuntu');

    const created = await createReadyImp(harness.client, { name: 'dev' });

    await harness.client.imps.sleep({ name: 'dev' });

    const memory = await readTaggedArtifact(harness.db, buildSleepTag(created.id));

    invariant(memory);

    const memFile = await harness.storage.openPart(memory.storageKey, 'mem');

    rmSync(memFile);

    return created;
  };

  return Object.assign(harness, {
    taintPath,
    bootIdPath,
    kmsgPath,
    procRoot,
    createContext,
    createTurns: (probeVm: VmRuntime['probeVm']) => {
      const context = createContext(() => Promise.resolve(), probeVm);

      return createImpTurns(context, (imp) => checkLiveness(context, imp));
    },
    createSleepingImpWithoutMemory,
  });
}

test('it finds a VM that died after its sleep wrote the snapshot asleep, not stopped', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await seedSleepMemory(ctx, imp.id, imp.lastActiveAt.getTime() + 1000, ctx.readIdentity());

  ctx.fake.alive.clear();

  const found = await ctx.imps.readImp({ kind: 'name', name: 'dev' });

  expect(found.state).toBe('sleeping');
});

test('it wakes an imp found asleep after its VM died from the snapshot', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await seedSleepMemory(ctx, imp.id, imp.lastActiveAt.getTime() + 1000, ctx.readIdentity());

  ctx.fake.alive.clear();

  await ctx.imps.readImp({ kind: 'name', name: 'dev' });

  const woken = await ctx.imps.wakeImp({ kind: 'name', name: 'dev' });

  expect(woken.state).toBe('running');
  expect(ctx.fake.wakes).toHaveLength(1);
});

test('it finds a dead VM with a snapshot from before its last activity stopped', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await seedSleepMemory(ctx, imp.id, imp.lastActiveAt.getTime() - 1000, ctx.readIdentity());

  ctx.fake.alive.clear();

  const found = await ctx.imps.readImp({ kind: 'name', name: 'dev' });

  expect(found.state).toBe('stopped');
});

test('it finds a dead VM stopped after a real sleep and wake left the snapshot behind it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });
  await ctx.imps.sleepImp({ kind: 'name', name: 'dev' });
  await ctx.imps.wakeImp({ kind: 'name', name: 'dev' });

  ctx.fake.alive.clear();

  const found = await ctx.imps.readImp({ kind: 'name', name: 'dev' });

  expect(found.state).toBe('stopped');
});

test('it finds a VM that its memory limit killed stopped, and says so', async () => {
  const stub = buildStubCpuCgroups({ isMemoryEnforced: true });

  const ctx = await setupTest({ cgroups: stub.cgroups });

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  stub.oomKills.set(imp.id, 1);
  ctx.fake.alive.clear();

  const found = await ctx.imps.readImp({ kind: 'name', name: 'dev' });

  expect(found.state).toBe('stopped');
  expect(found.error).toBe('its memory limit killed firecracker');
});

test('it finds a VM lost after a kernel oops stopped, and says so', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  writeFileSync(ctx.taintPath, '0\n');

  await ctx.imps.reconcileImps();
  await ctx.imps.createImp({ name: 'dev' });

  writeFileSync(ctx.taintPath, '128\n');

  ctx.fake.alive.clear();

  const found = await ctx.imps.readImp({ kind: 'name', name: 'dev' });
  const record = await readImpByName(ctx.db, 'dev');

  expect(found.state).toBe('stopped');
  expect(found.error).toBe('a kernel oops killed firecracker');
  expect(record?.hasOopsHold).toBe(true);
});

test('it gives the kernel oops as the trigger of the state change', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  writeFileSync(ctx.taintPath, '0\n');

  await ctx.imps.reconcileImps();
  await ctx.imps.createImp({ name: 'dev' });

  const changes: unknown[] = [];

  ctx.imps.events.subscribe((event) => {
    if (event.ev === 'ImpChanged' && event.reason === 'repaired') {
      changes.push(event.detail);
    }
  });

  writeFileSync(ctx.taintPath, '128\n');

  ctx.fake.alive.clear();

  await ctx.imps.readImp({ kind: 'name', name: 'dev' });

  expect(changes).toStrictEqual([{ trigger: 'a kernel oops killed firecracker' }]);
});

test('it logs that an imp a kernel oops killed stays off its disk until the host reboots', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  writeFileSync(ctx.taintPath, '0\n');

  await ctx.imps.reconcileImps();
  await ctx.imps.createImp({ name: 'dev' });

  writeFileSync(ctx.taintPath, '128\n');

  ctx.fake.alive.clear();

  await ctx.imps.readImp({ kind: 'name', name: 'dev' });

  expect(ctx.logs).toContain(
    'INFO impd.imps imp=dev a kernel oops killed firecracker; marked it stopped; it stays off its disk until the host reboots',
  );
});

test('it refuses to start an imp a kernel oops killed until the host reboots', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  writeFileSync(ctx.taintPath, '0\n');

  await ctx.imps.reconcileImps();
  await ctx.imps.createImp({ name: 'dev' });

  writeFileSync(ctx.taintPath, '128\n');

  ctx.fake.alive.clear();

  await ctx.imps.readImp({ kind: 'name', name: 'dev' });

  await expect(ctx.imps.startImp({ kind: 'name', name: 'dev' })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message:
      'the host needs a reboot: a kernel oops holds the disk of dev; reboot the host, then start it',
  });
});

test('it boots no VM on the disk of an imp a kernel oops killed', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  writeFileSync(ctx.taintPath, '0\n');

  await ctx.imps.reconcileImps();
  await ctx.imps.createImp({ name: 'dev' });

  writeFileSync(ctx.taintPath, '128\n');

  ctx.fake.alive.clear();

  await ctx.imps.readImp({ kind: 'name', name: 'dev' });

  const bootsBefore = ctx.fake.boots.length;

  await expect(ctx.imps.startImp({ kind: 'name', name: 'dev' })).toReject();

  expect(ctx.fake.boots).toHaveLength(bootsBefore);
});

test('it refuses to wake an imp whose VM a kernel oops killed after its sleep wrote the snapshot', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  writeFileSync(ctx.taintPath, '0\n');

  await ctx.imps.reconcileImps();

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await seedSleepMemory(ctx, imp.id, imp.lastActiveAt.getTime() + 1000, ctx.readIdentity());

  writeFileSync(ctx.taintPath, '128\n');

  ctx.fake.alive.clear();

  await ctx.imps.readImp({ kind: 'name', name: 'dev' });

  await expect(ctx.imps.wakeImp({ kind: 'name', name: 'dev' })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message:
      'the host needs a reboot: a kernel oops holds the disk of dev; reboot the host, then start it',
  });
});

test('it gives no kernel oops trigger to a VM that booted after impd saw the oops', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  writeFileSync(ctx.taintPath, '0\n');

  await ctx.imps.reconcileImps();

  writeFileSync(ctx.taintPath, '128\n');

  ctx.imps.readRebootReason();
  ctx.advance(1000);

  await ctx.imps.createImp({ name: 'dev' });

  ctx.fake.alive.clear();

  const found = await ctx.imps.readImp({ kind: 'name', name: 'dev' });

  expect(found.state).toBe('stopped');
  expect(found).not.toContainKey('error');
});

test('it gives no kernel oops trigger to a VM lost while the flag stays as impd found it at start', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  writeFileSync(ctx.taintPath, '128\n');

  await ctx.imps.reconcileImps();
  await ctx.imps.createImp({ name: 'dev' });

  ctx.fake.alive.clear();

  const found = await ctx.imps.readImp({ kind: 'name', name: 'dev' });

  expect(found.state).toBe('stopped');
  expect(found).not.toContainKey('error');
});

test('it holds only the imp whose Firecracker owned the thread a kernel oops killed', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  writeFileSync(ctx.taintPath, '0\n');

  await ctx.imps.reconcileImps();
  await ctx.imps.createImp({ name: 'hit' });
  await ctx.imps.createImp({ name: 'other' });

  const hit = await readImpByName(ctx.db, 'hit');
  const other = await readImpByName(ctx.db, 'other');

  invariant(typeof hit?.vmId === 'string');
  invariant(typeof other?.vmId === 'string');

  const otherPid = getStubPid(ctx.fake, other);
  const hitPid = getStubPid(ctx.fake, hit);

  mkdirSync(join(ctx.procRoot, String(hitPid), 'task', '4242'), {
    recursive: true,
  });

  mkdirSync(join(ctx.procRoot, String(hitPid), 'task', String(hitPid)), { recursive: true });

  mkdirSync(join(ctx.procRoot, String(otherPid), 'task', '5151'), {
    recursive: true,
  });

  mkdirSync(join(ctx.procRoot, String(otherPid), 'task', String(otherPid)), { recursive: true });

  await ctx.imps.sampleResources();

  writeFileSync(
    ctx.kmsgPath,
    [
      '1,812,90412345,-;BUG: unable to handle page fault for address: ffffc90000a3f000',
      '4,813,90412360,-;Oops: 0000 [#1] PREEMPT SMP NOPTI',
      '4,814,90412365,-;CPU: 3 PID: 4242 Comm: fc_vcpu 0 Tainted: P           O       6.8.0-45-generic #45-Ubuntu',
      '',
    ].join('\n'),
  );

  writeFileSync(ctx.taintPath, '128\n');

  ctx.fake.alive.clear();

  const foundHit = await ctx.imps.readImp({ kind: 'name', name: 'hit' });
  const foundOther = await ctx.imps.readImp({ kind: 'name', name: 'other' });

  expect(foundHit.error).toBe('a kernel oops killed firecracker');
  expect(foundOther.state).toBe('stopped');
  expect(foundOther).not.toContainKey('error');
});

test('it starts an imp whose VM died after a kernel oops killed a thread of another VM', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  writeFileSync(ctx.taintPath, '0\n');

  await ctx.imps.reconcileImps();
  await ctx.imps.createImp({ name: 'hit' });
  await ctx.imps.createImp({ name: 'other' });

  const hit = await readImpByName(ctx.db, 'hit');
  const other = await readImpByName(ctx.db, 'other');

  invariant(typeof hit?.vmId === 'string');
  invariant(typeof other?.vmId === 'string');

  const otherPid = getStubPid(ctx.fake, other);
  const hitPid = getStubPid(ctx.fake, hit);

  mkdirSync(join(ctx.procRoot, String(hitPid), 'task', '4242'), {
    recursive: true,
  });

  mkdirSync(join(ctx.procRoot, String(otherPid), 'task', '5151'), {
    recursive: true,
  });

  await ctx.imps.sampleResources();

  writeFileSync(
    ctx.kmsgPath,
    [
      '4,813,90412360,-;Oops: 0000 [#1] PREEMPT SMP NOPTI',
      '4,814,90412365,-;CPU: 3 PID: 4242 Comm: fc_vcpu 0 Tainted: P           O       6.8.0-45-generic #45-Ubuntu',
      '',
    ].join('\n'),
  );

  writeFileSync(ctx.taintPath, '128\n');

  ctx.fake.alive.delete(getStubPid(ctx.fake, hit));

  await ctx.imps.readImp({ kind: 'name', name: 'hit' });
  await ctx.imps.sampleResources();

  ctx.fake.alive.delete(getStubPid(ctx.fake, other));

  await ctx.imps.readImp({ kind: 'name', name: 'other' });

  const started = await ctx.imps.startImp({ kind: 'name', name: 'other' });

  expect(started.state).toBe('running');
});

test('it holds every imp lost after a kernel oops killed a thread that no VM owned', async () => {
  const ctx = await setupTest({ frozenClockMs: Date.UTC(2026, 9, 9, 12) });

  await ctx.createTestImage('ubuntu');

  writeFileSync(ctx.taintPath, '0\n');

  await ctx.imps.reconcileImps();
  await ctx.imps.createImp({ name: 'first' });
  await ctx.imps.createImp({ name: 'second' });

  const first = await readImpByName(ctx.db, 'first');
  const second = await readImpByName(ctx.db, 'second');

  invariant(typeof first?.vmId === 'string');
  invariant(typeof second?.vmId === 'string');

  const secondPid = getStubPid(ctx.fake, second);
  const firstPid = getStubPid(ctx.fake, first);

  mkdirSync(join(ctx.procRoot, String(firstPid), 'task', '4242'), {
    recursive: true,
  });

  mkdirSync(join(ctx.procRoot, String(secondPid), 'task', '5151'), {
    recursive: true,
  });

  await ctx.imps.sampleResources();

  ctx.setClock(ctx.now() - 7);

  writeFileSync(
    ctx.kmsgPath,
    [
      '4,813,90412360,-;Oops: 0000 [#1] PREEMPT SMP NOPTI',
      '4,814,90412365,-;CPU: 1 PID: 7777 Comm: z_rd_int Tainted: P           O       6.8.0-45-generic #45-Ubuntu',
      '',
    ].join('\n'),
  );

  writeFileSync(ctx.taintPath, '128\n');

  ctx.fake.alive.clear();

  const foundFirst = await ctx.imps.readImp({ kind: 'name', name: 'first' });
  const foundSecond = await ctx.imps.readImp({ kind: 'name', name: 'second' });

  expect(foundFirst.error).toBe('a kernel oops killed firecracker');
  expect(foundSecond.error).toBe('a kernel oops killed firecracker');
});

test('it logs at start that the host needs a reboot when the kernel has oopsed', async () => {
  const ctx = await setupTest();

  writeFileSync(ctx.taintPath, '128\n');

  await ctx.imps.reconcileImps();

  expect(ctx.logs).toContain(
    'INFO impd.imps the kernel oopsed since the host booted (taint flag D); the host needs a reboot',
  );
});

test('it starts an imp a kernel oops killed once the host has rebooted', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await ctx.imps.stopImp({ kind: 'name', name: 'dev' });

  await seedImpFact(ctx.db, imp.id, {
    kind: 'lost',
    sleptAt: null,
    awakeUntil: new Date(0),
    oom: false,
    fault: { owners: null, seenAt: Number.POSITIVE_INFINITY, bootID: null },
  });

  writeFileSync(ctx.taintPath, '0\n');

  const started = await ctx.imps.startImp({ kind: 'name', name: 'dev' });
  const record = await readImpByName(ctx.db, 'dev');

  expect(started.state).toBe('running');
  expect(record?.error).toBeNull();
});

test('it starts an imp held by an oops of an earlier boot after a new oops in another task', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await ctx.imps.stopImp({ kind: 'name', name: 'dev' });

  await seedImpFact(ctx.db, imp.id, {
    kind: 'lost',
    sleptAt: null,
    awakeUntil: new Date(0),
    oom: false,
    fault: { owners: null, seenAt: Number.POSITIVE_INFINITY, bootID: null },
  });

  writeFileSync(ctx.taintPath, '0\n');

  await ctx.imps.reconcileImps();

  writeFileSync(ctx.taintPath, '128\n');

  const started = await ctx.imps.startImp({ kind: 'name', name: 'dev' });

  expect(started.state).toBe('running');
});

test('it keeps the hold of an imp a kernel oops killed when impd starts with the flag still set', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await ctx.imps.stopImp({ kind: 'name', name: 'dev' });

  await seedImpFact(ctx.db, imp.id, {
    kind: 'lost',
    sleptAt: null,
    awakeUntil: new Date(0),
    oom: false,
    fault: { owners: null, seenAt: Number.POSITIVE_INFINITY, bootID: null },
  });

  writeFileSync(ctx.taintPath, '128\n');

  await ctx.imps.reconcileImps();

  await expect(ctx.imps.startImp({ kind: 'name', name: 'dev' })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
});

test('it clears the hold of an imp a kernel oops killed when impd starts with flag D clear', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await ctx.imps.stopImp({ kind: 'name', name: 'dev' });

  await seedImpFact(ctx.db, imp.id, {
    kind: 'lost',
    sleptAt: null,
    awakeUntil: new Date(0),
    oom: false,
    fault: { owners: null, seenAt: Number.POSITIVE_INFINITY, bootID: null },
  });

  writeFileSync(ctx.taintPath, '0\n');

  await ctx.imps.reconcileImps();

  const record = await readImpByName(ctx.db, 'dev');

  expect(record).toMatchObject({ error: null, hasOopsHold: false });

  expect(ctx.logs).toContain(
    'INFO impd.imps imp=dev the host rebooted since a kernel oops held its disk',
  );
});

test('it records the boot a kernel oops held the disk of an imp in', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  writeFileSync(ctx.taintPath, '0\n');
  writeFileSync(ctx.bootIdPath, '0e7c5a91-3d2b-4f86-b1a4-9c8e7d6f5a43\n');

  await ctx.imps.reconcileImps();
  await ctx.imps.createImp({ name: 'dev' });

  writeFileSync(ctx.taintPath, '128\n');

  ctx.fake.alive.clear();

  await ctx.imps.readImp({ kind: 'name', name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

  expect(record?.oopsBootId).toBe('0e7c5a91-3d2b-4f86-b1a4-9c8e7d6f5a43');
});

test('it clears the hold of an earlier boot when an oops set flag D before impd started', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await ctx.imps.stopImp({ kind: 'name', name: 'dev' });

  await seedImpFact(ctx.db, imp.id, {
    kind: 'lost',
    sleptAt: null,
    awakeUntil: new Date(0),
    oom: false,
    fault: {
      owners: null,
      seenAt: Number.POSITIVE_INFINITY,
      bootID: '0e7c5a91-3d2b-4f86-b1a4-9c8e7d6f5a43',
    },
  });

  writeFileSync(ctx.taintPath, '128\n');
  writeFileSync(ctx.bootIdPath, 'd24f8b63-5e1a-4c09-87b2-3a6f1e0c9d58\n');

  await ctx.imps.reconcileImps();

  const record = await readImpByName(ctx.db, 'dev');

  expect(record?.error).toBeNull();

  expect(ctx.logs).toContain(
    'INFO impd.imps imp=dev the host rebooted since a kernel oops held its disk',
  );
});

test('it starts an imp held in an earlier boot when an oops set flag D before impd started', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await ctx.imps.stopImp({ kind: 'name', name: 'dev' });

  await seedImpFact(ctx.db, imp.id, {
    kind: 'lost',
    sleptAt: null,
    awakeUntil: new Date(0),
    oom: false,
    fault: {
      owners: null,
      seenAt: Number.POSITIVE_INFINITY,
      bootID: '0e7c5a91-3d2b-4f86-b1a4-9c8e7d6f5a43',
    },
  });

  writeFileSync(ctx.taintPath, '128\n');
  writeFileSync(ctx.bootIdPath, 'd24f8b63-5e1a-4c09-87b2-3a6f1e0c9d58\n');

  await ctx.imps.reconcileImps();

  const started = await ctx.imps.startImp({ kind: 'name', name: 'dev' });

  expect(started.state).toBe('running');
});

test('it clears the hold of an earlier boot when impd cannot read the taint flag', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await ctx.imps.stopImp({ kind: 'name', name: 'dev' });

  await seedImpFact(ctx.db, imp.id, {
    kind: 'lost',
    sleptAt: null,
    awakeUntil: new Date(0),
    oom: false,
    fault: {
      owners: null,
      seenAt: Number.POSITIVE_INFINITY,
      bootID: '0e7c5a91-3d2b-4f86-b1a4-9c8e7d6f5a43',
    },
  });

  writeFileSync(ctx.taintPath, 'tainted\n');
  writeFileSync(ctx.bootIdPath, 'd24f8b63-5e1a-4c09-87b2-3a6f1e0c9d58\n');

  await ctx.imps.reconcileImps();

  const record = await readImpByName(ctx.db, 'dev');

  expect(record?.error).toBeNull();
});

test('it keeps the record of a hold of this boot when impd starts again with flag D set', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await ctx.imps.stopImp({ kind: 'name', name: 'dev' });

  await seedImpFact(ctx.db, imp.id, {
    kind: 'lost',
    sleptAt: null,
    awakeUntil: new Date(0),
    oom: false,
    fault: {
      owners: null,
      seenAt: Number.POSITIVE_INFINITY,
      bootID: 'd24f8b63-5e1a-4c09-87b2-3a6f1e0c9d58',
    },
  });

  writeFileSync(ctx.taintPath, '128\n');
  writeFileSync(ctx.bootIdPath, 'd24f8b63-5e1a-4c09-87b2-3a6f1e0c9d58\n');

  await ctx.imps.reconcileImps();

  const record = await readImpByName(ctx.db, 'dev');

  expect(record?.error).toBe('a kernel oops killed firecracker');
});

test('it refuses to start an imp held in this boot until the host reboots', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await ctx.imps.stopImp({ kind: 'name', name: 'dev' });

  await seedImpFact(ctx.db, imp.id, {
    kind: 'lost',
    sleptAt: null,
    awakeUntil: new Date(0),
    oom: false,
    fault: {
      owners: null,
      seenAt: Number.POSITIVE_INFINITY,
      bootID: 'd24f8b63-5e1a-4c09-87b2-3a6f1e0c9d58',
    },
  });

  writeFileSync(ctx.taintPath, '128\n');
  writeFileSync(ctx.bootIdPath, 'd24f8b63-5e1a-4c09-87b2-3a6f1e0c9d58\n');

  await ctx.imps.reconcileImps();

  await expect(ctx.imps.startImp({ kind: 'name', name: 'dev' })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
});

test('it keeps the hold of an earlier boot when impd cannot read the boot id', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await ctx.imps.stopImp({ kind: 'name', name: 'dev' });

  await seedImpFact(ctx.db, imp.id, {
    kind: 'lost',
    sleptAt: null,
    awakeUntil: new Date(0),
    oom: false,
    fault: {
      owners: null,
      seenAt: Number.POSITIVE_INFINITY,
      bootID: '0e7c5a91-3d2b-4f86-b1a4-9c8e7d6f5a43',
    },
  });

  writeFileSync(ctx.taintPath, '128\n');

  await ctx.imps.reconcileImps();

  const record = await readImpByName(ctx.db, 'dev');

  expect(record?.error).toBe('a kernel oops killed firecracker');
});

test('it keeps the record of a hold when impd starts with flag D set', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await ctx.imps.stopImp({ kind: 'name', name: 'dev' });

  await seedImpFact(ctx.db, imp.id, {
    kind: 'lost',
    sleptAt: null,
    awakeUntil: new Date(0),
    oom: false,
    fault: { owners: null, seenAt: Number.POSITIVE_INFINITY, bootID: null },
  });

  writeFileSync(ctx.taintPath, '128\n');

  await ctx.imps.reconcileImps();

  const record = await readImpByName(ctx.db, 'dev');

  expect(record?.error).toBe('a kernel oops killed firecracker');
});

test('it keeps every hold when impd starts without the taint file', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const first = await ctx.imps.createImp({ name: 'dev' });
  const second = await ctx.imps.createImp({ name: 'build' });

  await ctx.imps.stopImp({ kind: 'name', name: 'dev' });
  await ctx.imps.stopImp({ kind: 'name', name: 'build' });

  for (const impId of [first.id, second.id]) {
    await seedImpFact(ctx.db, impId, {
      kind: 'lost',
      sleptAt: null,
      awakeUntil: new Date(0),
      oom: false,
      fault: { owners: null, seenAt: Number.POSITIVE_INFINITY, bootID: null },
    });
  }

  await ctx.imps.reconcileImps();

  const records = await Promise.all(['dev', 'build'].map((name) => readImpByName(ctx.db, name)));

  expect(records.map((record) => record?.error)).toStrictEqual([
    'a kernel oops killed firecracker',
    'a kernel oops killed firecracker',
  ]);

  await expect(ctx.imps.startImp({ kind: 'name', name: 'dev' })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });

  await expect(ctx.imps.startImp({ kind: 'name', name: 'build' })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
});

test('it keeps the hold when impd starts with a taint file it cannot read', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await ctx.imps.stopImp({ kind: 'name', name: 'dev' });

  await seedImpFact(ctx.db, imp.id, {
    kind: 'lost',
    sleptAt: null,
    awakeUntil: new Date(0),
    oom: false,
    fault: { owners: null, seenAt: Number.POSITIVE_INFINITY, bootID: null },
  });

  mkdirSync(ctx.taintPath);

  await ctx.imps.reconcileImps();

  const record = await readImpByName(ctx.db, 'dev');

  expect(record?.error).toBe('a kernel oops killed firecracker');

  await expect(ctx.imps.startImp({ kind: 'name', name: 'dev' })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
});

test('it keeps the hold when impd starts with a malformed taint file', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await ctx.imps.stopImp({ kind: 'name', name: 'dev' });

  await seedImpFact(ctx.db, imp.id, {
    kind: 'lost',
    sleptAt: null,
    awakeUntil: new Date(0),
    oom: false,
    fault: { owners: null, seenAt: Number.POSITIVE_INFINITY, bootID: null },
  });

  writeFileSync(ctx.taintPath, 'tainted\n');

  await ctx.imps.reconcileImps();

  const record = await readImpByName(ctx.db, 'dev');

  expect(record?.error).toBe('a kernel oops killed firecracker');
});

test('it logs at start that held imps stay held when it cannot read the taint flag', async () => {
  const ctx = await setupTest();

  await ctx.imps.reconcileImps();

  expect(ctx.logs).toContain(
    'WARNING impd.imps cannot read the kernel taint flag; imps a kernel oops held stay held',
  );
});

test('it stops the group of a VM that the runtime reports gone, and marks its imp stopped', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const stops: unknown[] = [];

  const context = ctx.createContext((handle, options) => {
    stops.push({ handle, options });

    return Promise.resolve();
  });

  const created = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'gone', imageName: image.name, imageArtifactId: image.id }),
  );

  const running = await seedImpFact(ctx.db, created.id, {
    kind: 'booted',
    vmID: 'v_gone',
    bootID: null,
    cause: 'start',
    firecrackerVersion: 'v1.17.0',
    identityReset: false,
    detail: {},
  });

  const turns = createImpTurns(context, (imp) => checkLiveness(context, imp));

  const repaired = await turns.repairImp(running.id);

  invariant(repaired);

  expect({ state: repaired.state, stops }).toStrictEqual({
    state: 'stopped',
    stops: [{ handle: { vmm: 'firecracker', vmId: 'v_gone' }, options: { isGraceful: false } }],
  });
});

test('it lets go of the boot template that a lost VM restored from', async () => {
  const disk = buildStubDiskTools();

  const ctx = await setupTest({
    env: { IMP_BOOT_TEMPLATES: 'true', IMP_GUEST_NETNS: 'true' },
    cloneDisk: disk.cloneDisk,
    growFilesystem: disk.growFilesystem,
  });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  await ctx.imps.bootTemplates?.buildTemplate({ vcpus: 1, memoryMib: 256 });

  await createReadyImp(ctx.client, { name: 'second', vcpus: 1, memoryMib: 256 });

  const [template] = await readBootTemplates(ctx.db);

  invariant(template);

  const context = ctx.createContext(() => Promise.resolve());

  const running = await readImpByName(ctx.db, 'second');

  invariant(running);

  const turns = createImpTurns(context, (imp) => checkLiveness(context, imp));

  const repaired = await turns.repairImp(running.id);

  invariant(repaired);

  const holders = await readArtifactHolders(ctx.db, template.artifact.id);

  expect({ state: repaired.state, holders }).toStrictEqual({ state: 'stopped', holders: [] });
});

test('it sends an imp to error, keeping its handle, when a stray outlives the VM the row names', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const context = ctx.createContext(() => Promise.reject(new VmSurvivedError(4343)));

  const created = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'gone', imageName: image.name, imageArtifactId: image.id }),
  );

  const running = await seedImpFact(ctx.db, created.id, {
    kind: 'booted',
    vmID: 'v_gone',
    bootID: null,
    cause: 'start',
    firecrackerVersion: 'v1.17.0',
    identityReset: false,
    detail: {},
  });

  const turns = createImpTurns(context, (imp) => checkLiveness(context, imp));

  const held = await turns.repairImp(running.id);

  expect(held).toMatchObject({ state: 'error', vmId: 'v_gone' });
});

test('it finds a sleeping imp whose memory is gone stopped', async () => {
  const ctx = await setupTest();

  await ctx.createSleepingImpWithoutMemory();

  const found = await ctx.imps.readImp({ kind: 'name', name: 'dev' });

  expect(found.state).toBe('stopped');
});

test('it leaves a sleeping imp whose memory an open wake holds asleep', async () => {
  const ctx = await setupTest();
  const created = await ctx.createSleepingImpWithoutMemory();

  await seedOperation(ctx.db, {
    kind: WAKE_KIND,
    params: buildMockWakeParams({ impId: created.id }),
    targetId: created.id,
    state: 'queued',
    nowMs: ctx.now(),
  });

  const found = await ctx.imps.readImp({ kind: 'name', name: 'dev' });

  expect(found.state).toBe('sleeping');
});

test('#withImp refuses a caller whose token goes while the locked probe finds the VM healthy, and runs no action', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'dev', imageName: image.name, imageArtifactId: image.id }),
  );

  await seedImpFact(ctx.db, imp.id, {
    kind: 'booted',
    vmID: 'vm-dev',
    bootID: null,
    cause: 'start',
    firecrackerVersion: 'v1.17.0',
    identityReset: false,
    detail: {},
  });

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });

  const turns = ctx.createTurns(async () => {
    await removeTokenRecord(ctx.db, token.id);

    return true;
  });

  const before = await readImpById(ctx.db, imp.id);

  const action = mock(() => Promise.resolve());
  const refusal = turns.withImp({ kind: 'name', name: 'dev', caller }, action);

  await expect(refusal).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const after = await readImpById(ctx.db, imp.id);

  expect([action.mock.calls, after]).toStrictEqual([[], before]);
});

test('#withNewImp holds the ID through insertion and creation, then admits the next caller after a cancellation', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const turns = ctx.createTurns(() => Promise.resolve(true));
  const id = Bun.randomUUIDv7();

  const record = buildMockNewImp({
    id,
    name: 'birch',
    imageName: image.name,
    imageArtifactId: image.id,
  });

  const inserted = Promise.withResolvers<boolean>();
  const release = Promise.withResolvers<void>();
  const events: string[] = [];

  onTestFinished(() => {
    release.resolve();
  });

  const creating = turns.withNewImp(
    id,
    async () => {
      const tried = await turns.tryWithImp(id, () => Promise.resolve());
      const imp = await createImp(ctx.db, record);

      inserted.resolve(tried.ran);

      return imp;
    },
    async () => {
      await release.promise;

      events.push('created');
    },
  );

  const ranBeforeInsert = await inserted.promise;

  const controller = new AbortController();

  const cancelled = turns.withImpId(id, () => Promise.resolve(events.push('cancelled')), {
    signal: controller.signal,
  });

  const waiting = turns.withImpId(id, (held) =>
    Promise.resolve(events.push(held?.name ?? 'missing')),
  );

  controller.abort(new Error('disconnected'));

  await expect(cancelled).rejects.toThrow('disconnected');

  const queued = turns.countQueued(id);

  release.resolve();

  await Promise.all([creating, waiting]);

  expect({ ranBeforeInsert, queued, events }).toStrictEqual({
    ranBeforeInsert: false,
    queued: 2,
    events: ['created', 'birch'],
  });
});

test('#repairImp invalidates a running read when it takes the turn', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'chalk', imageName: image.name, imageArtifactId: image.id }),
  );

  await seedImpFact(ctx.db, imp.id, {
    kind: 'booted',
    vmID: 'vm-chalk',
    bootID: null,
    cause: 'start',
    firecrackerVersion: 'v1.17.0',
    identityReset: false,
    detail: {},
  });

  const turns = ctx.createTurns(() => Promise.resolve(false));
  const read = turns.observeTurn(imp.id, 'now');

  const repaired = await turns.repairImp(imp.id);

  invariant(repaired);

  const fresh = turns.observeTurn(imp.id, 'now');

  expect(repaired.state).toBe('stopped');
  expect(read.isFree()).toBeFalse();
  expect(fresh.isFree()).toBeTrue();

  read.end();
  fresh.end();
});

test("#tryWithImp runs the move's own call on a moving imp", async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpMove(ctx.db, imp.id, 'receiving');

  const turns = ctx.createTurns(() => Promise.resolve(true));

  const result = await turns.tryWithImp(imp.id, (locked) => Promise.resolve(locked?.moveState), {
    token: buildClaimToken('moves', 'arriving/seed'),
  });

  expect(result).toStrictEqual({ ran: true, value: 'receiving' });
});

test('it lists 100 imps without writing any row, even when their VMs have died', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  for (let slot = 0; slot < 100; slot++) {
    const imp = await createImp(
      ctx.db,
      buildMockNewImp({
        name: `grove-${String(slot)}`,
        imageName: image.name,
        imageArtifactId: image.id,
        slot,
        ip: `10.66.${String(slot)}.2`,
      }),
    );

    await seedImpFact(ctx.db, imp.id, {
      kind: 'booted',
      vmID: `v_${String(slot)}`,
      bootID: null,
      cause: 'start',
      firecrackerVersion: 'v1.17.0',
      identityReset: false,
      detail: {},
    });
  }

  const changes = ctx.db.sqlite.query('SELECT total_changes()');
  const before = changes.get();

  const listed = await ctx.client.imps.list();

  expect(changes.get()).toStrictEqual(before);
  expect(listed).toHaveLength(100);
  expect(new Set(listed.map((imp) => imp.state))).toStrictEqual(new Set(['running']));
});

test('it takes an event snapshot without writing any row after a VM dies', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await ctx.imps.createImp({ name: 'elm' });

  ctx.fake.alive.clear();

  const changes = ctx.db.sqlite.query('SELECT total_changes()');
  const before = changes.get();

  const page = await ctx.client.events.list({});

  expect(changes.get()).toStrictEqual(before);

  expect(page.events).toStrictEqual([
    expect.objectContaining({
      ev: 'ImpAdded',
      reason: 'snapshot',
      imp: expect.objectContaining({ id: created.id, state: 'running' }),
    }),
  ]);
});

test('it repairs a dead guest on the next idle pass without a reader', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await ctx.imps.createImp({ name: 'elm' });

  ctx.fake.alive.clear();

  await ctx.impd.idle.runCheck();

  const after = await readImpById(ctx.db, created.id);

  expect(after?.state).toBe('stopped');
});

test('it wakes a dead guest on the first connection without waiting for the next idle pass', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await ctx.imps.createImp({ name: 'elm' });

  ctx.fake.alive.clear();

  const guest = await ctx.imps.openGuest(
    { kind: 'resolved', imp: { id: created.id, name: created.name, project: null } },
    { mode: 'wake', countAs: 'proxy' },
  );

  onTestFinished(guest.end);

  expect(guest.wokeMs).not.toBeNull();
  expect(guest.imp.state).toBe('running');
});

test('#findImp returns the recorded row without probing a dead VM', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await ctx.imps.createImp({ name: 'cedar' });
  const imp = await readImpById(ctx.db, created.id);

  invariant(imp);

  const probe = mock(() => Promise.resolve(false));
  const turns = ctx.createTurns(probe);

  const found = await turns.findImp({ kind: 'resolved', imp });

  expect(found).toStrictEqual(imp);
  expect(probe).not.toHaveBeenCalled();
});

test('#repairImp answers with the current row while a turn is held', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'cedar' });

  const found = await ctx.imps.withImpId(imp.id, () => {
    ctx.fake.alive.clear();

    return ctx.imps.repairImp(imp.id);
  });

  expect(found?.state).toBe('running');
});

test('#repairImp leaves the row alone after admission closes', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'cedar' });

  const probe = mock(() => Promise.resolve(false));
  const turns = ctx.createTurns(probe);

  turns.stopAdmission();

  const found = await turns.repairImp(imp.id);

  expect(found?.state).toBe('running');
  expect(probe).not.toHaveBeenCalled();
});

test('it lets a periodic reading wait for an active status check of the same VM', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await ctx.imps.createImp({ name: 'birch' });

  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<boolean>();

  const turns = ctx.createTurns(() => {
    entered.resolve();

    return release.promise;
  });

  const sample = turns.observeActivity(imp.id);

  onTestFinished(sample.end);

  const status = turns.readImpForView({ kind: 'name', name: imp.name });

  await entered.promise;

  const pending = sample.findRepair();
  const free = sample.isFree();

  release.resolve(true);

  await pending;

  const current = await status;

  expect(pending).toBeInstanceOf(Promise);
  expect(free).toBeFalse();
  expect(sample.isFree()).toBeTrue();
  expect(current.state).toBe('running');
  expect(current.id).toBe(imp.id);
});

test('#repairImp returns null when the imp has gone', async () => {
  const ctx = await setupTest();
  const found = await ctx.imps.repairImp('gone');

  expect(found).toBeNull();
});

test('it returns the committed row and logs the cause when a repair fails during cleanup', async () => {
  const groups = buildStubCpuCgroups();

  const ctx = await setupTest({
    cgroups: {
      ...groups.cgroups,
      remove: () => Promise.reject(new Error('could not remove group')),
    },
  });

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'maple' });

  ctx.fake.alive.clear();

  const found = await ctx.client.imps.get({ name: 'maple' });

  expect([found.id, found.state]).toStrictEqual([imp.id, 'stopped']);
  expect(ctx.logs).toContainEqual(expect.stringContaining('could not remove group'));
});

test('it reads the recorded row without taking a turn while storage collection runs', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'maple' });

  ctx.fake.alive.clear();

  const read = await ctx.storageGate.runAlone(async () => {
    const found = await ctx.client.imps.get({ name: 'maple' });

    return { state: found.state, queued: ctx.imps.countTurnQueue(imp.id) };
  }, 0);

  expect(read).toStrictEqual({ ran: true, value: { state: 'running', queued: 0 } });
});

test('it still fails a lifecycle operation when a repair fails during cleanup', async () => {
  const groups = buildStubCpuCgroups();

  const ctx = await setupTest({
    cgroups: {
      ...groups.cgroups,
      remove: () => Promise.reject(new Error('could not remove group')),
    },
  });

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'maple' });

  ctx.fake.alive.clear();

  const starting = ctx.imps.startImp({ kind: 'name', name: 'maple' });

  await expect(starting).rejects.toThrow('could not remove group');
});

test('it refuses a start until the host reboots when a VM disappeared while impd was down', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'larch' });

  ctx.fake.alive.clear();

  writeFileSync(ctx.taintPath, '128\n');
  writeFileSync(ctx.bootIdPath, 'b2e54951-bd41-46d7-95b7-11dd44ad8fde\n');

  await ctx.restartImpd();

  const after = await readImpById(ctx.db, imp.id);

  expect(after).toMatchObject({
    state: 'stopped',
    vmId: null,
    hasOopsHold: true,
    oopsBootId: 'b2e54951-bd41-46d7-95b7-11dd44ad8fde',
  });

  await expect(ctx.imps.startImp({ kind: 'name', name: 'larch' })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
});

test.each(['stop', 'sleep'] as const)(
  'it holds the disk when a kernel fault names the VM during %s',
  async (action) => {
    const ctx = await setupTest({ frozenClockMs: Date.UTC(2026, 9, 9, 12) });

    await ctx.createTestImage('ubuntu');

    writeFileSync(ctx.taintPath, '0\n');

    await ctx.imps.reconcileImps();

    const created = await ctx.imps.createImp({ name: 'ash' });
    const imp = await readImpById(ctx.db, created.id);

    invariant(typeof imp?.vmId === 'string');

    const pid = getStubPid(ctx.fake, imp);

    mkdirSync(join(ctx.procRoot, String(pid), 'task', '7186'), { recursive: true });
    mkdirSync(join(ctx.procRoot, String(pid), 'task', String(pid)), { recursive: true });

    await ctx.imps.sampleResources();

    ctx.setClock(ctx.now() - 7);

    writeFileSync(ctx.bootIdPath, 'e33ffb37-1101-4027-96ee-7adcbcde66bb\n');

    writeFileSync(
      ctx.kmsgPath,
      '4,731,94513145,-;Oops: 0000 [#1] PREEMPT SMP NOPTI\n4,732,94513153,-;CPU: 1 PID: 7186 Comm: fc_vcpu 0 Tainted: P O 6.8.0\n',
    );

    writeFileSync(ctx.taintPath, '128\n');

    await ctx.client.imps[action]({ name: 'ash' });

    const after = await readImpById(ctx.db, imp.id);

    expect(after).toMatchObject({
      vmId: null,
      hasOopsHold: true,
      oopsBootId: 'e33ffb37-1101-4027-96ee-7adcbcde66bb',
    });
  },
);

test('it leaves a deliberately stopped disk free when no VM owns a kernel fault', async () => {
  const ctx = await setupTest({ frozenClockMs: Date.UTC(2026, 9, 9, 12) });

  await ctx.createTestImage('ubuntu');

  writeFileSync(ctx.taintPath, '0\n');

  await ctx.imps.reconcileImps();

  const created = await ctx.imps.createImp({ name: 'birch' });

  await ctx.imps.sampleResources();

  ctx.setClock(ctx.now() - 7);

  writeFileSync(ctx.taintPath, '128\n');

  await ctx.imps.stopImp({ kind: 'name', name: 'birch' });

  const after = await readImpById(ctx.db, created.id);

  expect(after).toMatchObject({
    state: 'stopped',
    vmId: null,
    hasOopsHold: false,
    oopsBootId: null,
  });
});

test('it holds a failed stop’s survivor that died while impd was down', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await ctx.imps.createImp({ name: 'cypress' });

  ctx.fake.queue('stop', 'fail');

  await ctx.imps.stopImp({ kind: 'name', name: 'cypress' }).catch(() => {});

  ctx.fake.alive.clear();

  writeFileSync(ctx.taintPath, '128\n');

  await ctx.restartImpd();

  const after = await readImpById(ctx.db, created.id);

  expect(after).toMatchObject({ state: 'error', vmId: null, hasOopsHold: true });

  await expect(ctx.imps.startImp({ kind: 'name', name: 'cypress' })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
});

test.each([
  {
    name: 'kernel boot',
    template: false,
    call: 'resume',
    step: 'guestResume',
    boots: 2,
    restores: 0,
  },
  {
    name: 'template restore',
    template: true,
    call: 'waitForParkedGuest',
    step: 'parkedAgent',
    boots: 1,
    restores: 1,
  },
] as const)('it records a kernel fault on a replacement $name', async (scenario) => {
  const owners = new Set<string>();

  const disk = buildStubDiskTools();

  const ctx = await setupTest({
    frozenClockMs: 1000,
    env: { IMP_BOOT_TEMPLATES: String(scenario.template), IMP_GUEST_NETNS: 'true' },
    cloneDisk: disk.cloneDisk,
    growFilesystem: disk.growFilesystem,
    boundaries: {
      imps: {
        kernelOops: {
          ...NO_KERNEL_OOPS,
          readFlag: () => (owners.size > 0 ? 'set' : 'clear'),
          readOopsSeenAt: () => (owners.size > 0 ? 1100 : null),
          readCurrentBootId: () => 'host-5',
          readOopsOwners: () => owners,
        },
      },
    },
  });

  await ctx.createTestImage('ubuntu');

  const target = { kind: 'name', name: 'cypress' } as const;

  const created = await ctx.imps.createImp({ name: target.name, vcpus: 1, memoryMib: 256 });

  await ctx.imps.bootTemplates?.buildTemplate({ vcpus: 1, memoryMib: 256 });

  ctx.fake.queue('stop', 'fail');

  await toSettledResult(ctx.imps.stopImp(target));

  const survivor = await readImpById(ctx.db, created.id);

  invariant(survivor?.state === 'error' && survivor.vmId !== null);

  const oldPid = getStubPid(ctx.fake, survivor);
  const gate = ctx.fake.holdCall(scenario.call, 'before');

  onTestFinished(gate.release);

  ctx.fake.queue(scenario.step, 'fail');
  ctx.advance(100);

  const starting = toSettledResult(ctx.imps.startImp(target));

  await gate.reached;

  const group = readGroupRecord(buildTestVmPaths(ctx.dataDir, created.id));

  const during = await readImpById(ctx.db, created.id);

  invariant(group !== null && group.vmId !== survivor.vmId);
  invariant(during?.vmId === null && !ctx.fake.alive.has(oldPid));

  expect(during.state).toBe('error');
  expect(during.error).toBe(survivor.error);

  owners.add(group.vmId);

  invariant(ctx.fake.alive.delete(getStubPid(ctx.fake, group)));

  gate.release();

  const boot = await starting;
  const failed = await readImpById(ctx.db, created.id);

  expect({
    status: boot.status,
    state: failed?.state,
    vmId: failed?.vmId,
    hasOopsHold: failed?.hasOopsHold,
    oopsBootId: failed?.oopsBootId,
    error: failed?.error,
    diskChangedAtMs: failed?.diskChangedAtMs,
  }).toStrictEqual({
    status: 'rejected',
    state: 'error',
    vmId: null,
    hasOopsHold: true,
    oopsBootId: 'host-5',
    error: KERNEL_OOPS_TRIGGER,
    diskChangedAtMs: 1100,
  });

  await expect(ctx.imps.startImp(target)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

  expect({
    boots: ctx.fake.bootPlans.length,
    restores: ctx.fake.restorePlans.length,
  }).toStrictEqual({
    boots: scenario.boots,
    restores: scenario.restores,
  });
});

test('it refuses a live fork when another VM occupies the source cgroup', async () => {
  const stub = buildStubCpuCgroups();
  let isShared = false;

  const ctx = await setupTest({
    cgroups: { ...stub.cgroups, probeExclusive: () => !isShared },
    env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true', IMP_MEMORY_FORKS: 'true' },
  });

  ctx.fake.agent.version = '0.22.0';

  const image = await ctx.createTestImage('ubuntu');
  const source = await ctx.imps.createImp({ name: 'alder' });

  const copy = await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'sprout',
      imageName: image.name,
      imageArtifactId: image.id,
      slot: 67,
      ip: '10.66.1.14',
    }),
  );

  const before = [...stub.calls];

  isShared = true;

  const attempt = ctx.imps.withImpId(source.id, (running) => {
    invariant(running);

    return ctx.imps.tryWithImp(copy.id, (fork) => {
      invariant(fork);

      return ctx.imps.memoryFork.run(running, fork);
    });
  });

  await expect(attempt).rejects.toThrow('does not exclusively own');

  const retained = await readImpById(ctx.db, source.id);

  expect(stub.calls).toStrictEqual(before);
  expect(retained).toMatchObject({ state: 'running' });
});

test('it holds a fork source that died before the copy step could record an undo', async () => {
  const failure = buildTransactionFailure();

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
    env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true', IMP_MEMORY_FORKS: 'true' },
    wrapDatabase: failure.wrap,
  });

  ctx.fake.agent.version = '0.22.0';

  const image = await ctx.createTestImage('ubuntu');

  writeFileSync(ctx.taintPath, '0');

  await ctx.imps.reconcileImps();

  const source = await ctx.imps.createImp({ name: 'alder' });

  const copy = await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'sprout',
      imageName: image.name,
      imageArtifactId: image.id,
      slot: 67,
      ip: '10.66.1.14',
    }),
  );

  const attempt = ctx.imps.withImpId(source.id, (running) => {
    invariant(running);

    return ctx.imps.tryWithImp(copy.id, (fork) => {
      invariant(fork);
      writeFileSync(ctx.taintPath, '128');

      ctx.fake.alive.clear();
      failure.arm();

      return ctx.imps.memoryFork.run(running, fork);
    });
  });

  await expect(attempt).rejects.toThrow('the database failed');

  const stopped = await readImpById(ctx.db, source.id);

  expect(stopped).toMatchObject({ state: 'stopped', vmId: null, hasOopsHold: true });
});

test('it commits a named wake fault before undo returns to the caller that removes the group', async () => {
  const ctx = await setupTest({
    boundaries: {
      imps: {
        kernelOops: {
          ...NO_KERNEL_OOPS,
          readOopsSeenAt: () => Number.POSITIVE_INFINITY,
          readCurrentBootId: () => 'host-4',
          readOopsOwners: () => new Set(['v_affected']),
        },
      },
    },
  });

  await ctx.createTestImage('ubuntu');

  const created = await ctx.imps.createImp({ name: 'sycamore' });

  await ctx.imps.sleepImp({ kind: 'name', name: 'sycamore' });

  const deps = ctx.imps.wakeDependencies;

  const head = await ctx.db.log.readHead();

  const held = await deps.writeVmEnd({
    impID: created.id,
    vmID: 'v_affected',
    kind: 'wake',
    how: 'lost',
    recovered: false,
  });

  const row = await readImpById(ctx.db, created.id);
  const last = await ctx.db.log.readHead();

  expect(held).toBeTrue();
  expect(row).toMatchObject({ state: 'sleeping', hasOopsHold: true, oopsBootId: 'host-4' });
  expect(last).toBe(head + 1);
});

test('it leaves a later wake free when the old wake owned the fault on the same memory', async () => {
  const ctx = await setupTest({
    boundaries: {
      imps: {
        kernelOops: {
          ...NO_KERNEL_OOPS,
          readOopsSeenAt: () => Number.POSITIVE_INFINITY,
          readOopsOwners: () => new Set(['v_previous']),
        },
      },
    },
  });

  await ctx.createTestImage('ubuntu');

  const created = await ctx.imps.createImp({ name: 'juniper' });

  await ctx.imps.sleepImp({ kind: 'name', name: 'juniper' });

  const deps = ctx.imps.wakeDependencies;

  const before = await readImpById(ctx.db, created.id);

  const held = await deps.writeVmEnd({
    impID: created.id,
    vmID: 'v_current',
    kind: 'wake',
    how: 'lost',
    recovered: false,
  });

  const after = await readImpById(ctx.db, created.id);

  expect(held).toBeFalse();
  expect(after).toStrictEqual(before);
});

test.each([
  { vmID: 'v_earlier', shouldHold: false, rowChange: {}, events: 0 },
  {
    vmID: 'v_survivor',
    shouldHold: true,
    rowChange: {
      vmId: null,
      hasOopsHold: true,
      oopsBootId: 'host-4',
      error: KERNEL_OOPS_TRIGGER,
      diskChangedAtMs: 1100,
    },
    events: 1,
  },
])('#writeVmEnd holds an error row for $vmID only if it names that VM', async (scenario) => {
  const ctx = await setupTest({
    frozenClockMs: 1000,
    boundaries: {
      imps: {
        kernelOops: {
          ...NO_KERNEL_OOPS,
          readOopsSeenAt: () => 1100,
          readCurrentBootId: () => 'host-4',
          readOopsOwners: () => new Set([scenario.vmID]),
        },
      },
    },
  });

  await ctx.createTestImage('ubuntu');

  const created = await ctx.imps.createImp({ name: 'linden' });

  const before = await seedImpFact(ctx.db, created.id, {
    kind: 'failed',
    survivor: 'v_survivor',
    error: 'could not stop the woken VM',
  });

  const head = await ctx.db.log.readHead();

  ctx.advance(100);

  const held = await ctx.imps.wakeDependencies.writeVmEnd({
    impID: created.id,
    vmID: scenario.vmID,
    kind: 'wake',
    how: 'lost',
    recovered: false,
  });

  const after = await readImpById(ctx.db, created.id);
  const cursor = await ctx.db.log.readHead();

  expect({ held, row: after, cursor }).toStrictEqual({
    held: scenario.shouldHold,
    row: { ...before, ...scenario.rowChange },
    cursor: head + scenario.events,
  });
});

test.each([
  { evidence: 'without a replacement', report: {} },
  { evidence: 'with a different replacement', report: { replacedVM: 'v_stopped' } },
])('#writeVmEnd refuses a late boot end $evidence', async (scenario) => {
  const ctx = await setupTest({
    frozenClockMs: 1000,
    boundaries: {
      imps: {
        kernelOops: {
          ...NO_KERNEL_OOPS,
          readOopsSeenAt: () => 1100,
          readCurrentBootId: () => 'host-6',
          readOopsOwners: () => new Set(['v_earlier']),
        },
      },
    },
  });

  await ctx.createTestImage('ubuntu');

  const target = { kind: 'name', name: 'linden' } as const;

  const created = await ctx.imps.createImp({ name: target.name });

  ctx.fake.queue('stop', 'fail');

  await toSettledResult(ctx.imps.stopImp(target));

  const survivor = await readImpById(ctx.db, created.id);

  invariant(survivor?.state === 'error' && survivor.vmId !== null);

  const head = await ctx.db.log.readHead();

  ctx.advance(100);

  const held = await ctx.imps.wakeDependencies.writeVmEnd({
    impID: survivor.id,
    vmID: 'v_earlier',
    kind: 'boot',
    how: 'lost',
    recovered: false,
    ...scenario.report,
  });

  const row = await readImpById(ctx.db, survivor.id);
  const cursor = await ctx.db.log.readHead();

  ctx.fake.queue('guestResume', 'fail');

  const start = await toSettledResult(ctx.imps.startImp(target));
  const failed = await readImpById(ctx.db, survivor.id);

  expect({ held, row, cursor, start: start.status, failed }).toStrictEqual({
    held: false,
    row: survivor,
    cursor: head,
    start: 'rejected',
    failed: { ...survivor, vmId: null, error: 'boot failed: resume failed', diskChangedAtMs: 1100 },
  });
});

test('#writeVmEnd holds a recovered failed launch that never reached its row', async () => {
  const ctx = await setupTest({
    frozenClockMs: 1000,
    boundaries: {
      imps: {
        kernelOops: {
          ...NO_KERNEL_OOPS,
          readOopsSeenAt: () => 1100,
          readCurrentBootId: () => 'host-4',
          readOopsOwners: () => new Set(['v_unpublished']),
        },
      },
    },
  });

  await ctx.createTestImage('ubuntu');

  const created = await ctx.imps.createImp({ name: 'ash' });

  await ctx.imps.stopImp({ kind: 'name', name: 'ash' });

  const before = await readImpById(ctx.db, created.id);
  const head = await ctx.db.log.readHead();

  invariant(before?.vmId === null);

  ctx.advance(100);

  const held = await ctx.imps.wakeDependencies.writeVmEnd({
    impID: created.id,
    vmID: 'v_unpublished',
    kind: 'boot',
    how: 'lost',
    recovered: true,
    startedAtMs: 1050,
  });

  const after = await readImpById(ctx.db, created.id);
  const cursor = await ctx.db.log.readHead();

  expect({ held, row: after, cursor }).toStrictEqual({
    held: true,
    row: {
      ...before,
      state: 'error',
      vmId: null,
      hasOopsHold: true,
      oopsBootId: 'host-4',
      error: KERNEL_OOPS_TRIGGER,
      diskChangedAtMs: 1100,
    },
    cursor: head + 1,
  });
});

test('it ignores a recycled thread for a later launch after an error erased the awake time', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const seen = ctx.now();

  ctx.advance(2000);

  const created = await ctx.imps.createImp({ name: 'rowan' });

  ctx.fake.queue('stop', 'fail');

  await toSettledResult(ctx.imps.stopImp({ kind: 'name', name: 'rowan' }));

  const survivor = await readImpById(ctx.db, created.id);

  invariant(typeof survivor?.vmId === 'string');

  const owners = new Set([survivor.vmId]);

  const context = ctx.createContext(() => Promise.resolve(), undefined, {
    ...NO_KERNEL_OOPS,
    readOopsSeenAt: () => seen,
    readOopsOwners: () => owners,
  });

  context.faults.sampleKernelFault(survivor);

  const fault = context.faults.readVMFault(survivor, survivor.vmId);

  expect(fault).toBeNull();
});

test.each(['boot', 'wake'] as const)(
  'it ignores an earlier fault during a later %s failure',
  async (kind) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    writeFileSync(ctx.taintPath, '0');

    await ctx.imps.reconcileImps();

    const created = await ctx.imps.createImp({ name: 'elm' });

    const prepare = kind === 'boot' ? 'stop' : 'sleep';

    await ctx.client.imps[prepare]({ name: 'elm' });

    writeFileSync(ctx.taintPath, '128');

    ctx.imps.readRebootReason();
    ctx.advance(4000);

    const held = await ctx.imps.wakeDependencies.writeVmEnd({
      impID: created.id,
      vmID: 'v_later',
      kind,
      how: 'lost',
      recovered: false,
      startedAtMs: ctx.now(),
    });

    expect(held).toBeFalse();
  },
);

test.each([-7, 0, 1000])(
  'it rejects a recycled thread on a later VM after a clock change of %i ms',
  async (delta) => {
    const ctx = await setupTest({ frozenClockMs: Date.UTC(2026, 9, 9, 12) });

    await ctx.createTestImage('ubuntu');

    writeFileSync(ctx.taintPath, '0');

    await ctx.imps.reconcileImps();

    const created = await ctx.imps.createImp({ name: 'beech' });
    const earlier = await readImpById(ctx.db, created.id);

    invariant(typeof earlier?.vmId === 'string');

    const buildTaskPath = (pid: number) => join(ctx.procRoot, String(pid), 'task', '7161');

    mkdirSync(buildTaskPath(getStubPid(ctx.fake, earlier)), { recursive: true });

    await ctx.imps.sampleResources();
    await ctx.client.imps.stop({ name: 'beech' });

    writeFileSync(ctx.taintPath, '128');

    ctx.imps.readRebootReason();
    ctx.setClock(ctx.now() + delta);

    await ctx.imps.startImp({ kind: 'name', name: 'beech' });

    const later = await readImpById(ctx.db, created.id);

    invariant(typeof later?.vmId === 'string');
    invariant(later.vmId !== earlier.vmId);
    mkdirSync(buildTaskPath(getStubPid(ctx.fake, later)), { recursive: true });

    writeFileSync(
      ctx.kmsgPath,
      '4,611,94513145,-;Oops: 0000 [#1] PREEMPT SMP NOPTI\n4,612,94513153,-;CPU: 1 PID: 7161 Comm: fc_vcpu 0 Tainted: P O 6.8.0\n',
    );

    await ctx.imps.sampleResources();

    const fault = ctx.imps.wakeDependencies.readKernelFault();

    invariant(fault?.owners?.has(later.vmId) === true);

    await ctx.client.imps.stop({ name: 'beech' });

    const after = await readImpById(ctx.db, created.id);

    expect(after?.hasOopsHold).toBeFalse();
  },
);

test.each(['boot', 'wake', 'loss', 'failed stop'] as const)(
  'it keeps a hold after a clock regression during %s before the next periodic sample',
  async (scenario) => {
    const ctx = await setupTest({
      frozenClockMs: Date.UTC(2026, 9, 9, 12),
      boundaries: { host: { threads: { readThreadIds: () => Promise.resolve([7103]) } } },
    });

    await ctx.createTestImage('ubuntu');

    writeFileSync(ctx.taintPath, '0');

    await ctx.imps.reconcileImps();

    const created = await ctx.imps.createImp({ name: 'cedar' });

    const target = { kind: 'name', name: 'cedar' } as const;

    if (scenario === 'wake') {
      await ctx.client.imps.sleep({ name: 'cedar' });
      await ctx.imps.startImp(target);
    }

    if (scenario === 'failed stop') {
      await ctx.imps.sampleResources();

      ctx.fake.queue('stop', 'fail');

      await toSettledResult(ctx.imps.stopImp(target));

      const survivor = await readImpById(ctx.db, created.id);

      invariant(
        survivor?.state === 'error' && survivor.vmId !== null && survivor.awakeSince === null,
      );
    }

    ctx.setClock(ctx.now() - 7);

    if (scenario !== 'loss') {
      writeFileSync(
        ctx.kmsgPath,
        '4,611,94513145,-;Oops: 0000 [#1] PREEMPT SMP NOPTI\n4,612,94513153,-;CPU: 1 PID: 7103 Comm: fc_vcpu 0 Tainted: P O 6.8.0\n',
      );
    }

    writeFileSync(ctx.taintPath, '128');

    if (scenario === 'loss' || scenario === 'failed stop') {
      ctx.fake.alive.clear();

      await ctx.imps.readImp(target);
    } else {
      await ctx.imps.stopImp(target);
    }

    const after = await readImpById(ctx.db, created.id);

    expect(after?.hasOopsHold).toBeTrue();
  },
);

test('it uses the sampled VM owner after the log rolls over and the clock moves back', async () => {
  const ctx = await setupTest({ frozenClockMs: 120_000 });

  await ctx.createTestImage('ubuntu');

  writeFileSync(ctx.taintPath, '0');

  await ctx.imps.createImp({ name: 'bamboo' });
  await ctx.imps.createImp({ name: 'thorn' });

  const first = await readImpByName(ctx.db, 'bamboo');

  invariant(typeof first?.vmId === 'string');

  const pid = getStubPid(ctx.fake, first);

  mkdirSync(join(ctx.procRoot, String(pid), 'task', '618'), { recursive: true });

  await ctx.imps.sampleResources();

  writeFileSync(
    ctx.kmsgPath,
    '4,20,300,-;Oops: 0000 [#1] SMP\n4,21,301,-;CPU: 1 PID: 618 Comm: worker\n',
  );

  writeFileSync(ctx.taintPath, '128');

  await ctx.imps.sampleResources();

  rmSync(ctx.kmsgPath);

  ctx.advance(-5000);
  ctx.fake.alive.clear();

  await ctx.imps.readImp({ kind: 'name', name: 'bamboo' });
  await ctx.imps.readImp({ kind: 'name', name: 'thorn' });

  const hit = await readImpByName(ctx.db, 'bamboo');
  const missed = await readImpByName(ctx.db, 'thorn');

  expect([hit?.hasOopsHold, missed?.hasOopsHold]).toStrictEqual([true, false]);
});
