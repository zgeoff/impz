import { expect, onTestFinished, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection } from '@zgeoff/std';
import { updateEnv } from '@zgeoff/testing';
import { claimFreePorts } from '@zgeoff/testing/process';
import invariant from 'tiny-invariant';
import { pickGuestNic } from '../../../host-net/leases/pick-guest-nic';
import { REGISTERED_MIGRATIONS } from '../../../impd/registered-migrations';
import { readImpByName } from '../../../platform/db/list-imps';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { readImpEventsAfter } from '../../../platform/db/read-imp-events-after';
import { CAPTURE_KIND } from '../../../platform/db/read-open-captures';
import { runMigrations } from '../../../platform/db/run-migrations';
import { withImpTransaction } from '../../../platform/db/with-imp-transaction';
import { getStubPid } from '../../../test-utils/imps/get-stub-pid';
import { readBrokenInvariants } from '../../../test-utils/imps/read-broken-invariants';
import { buildOperationKiller } from '../../../test-utils/platform/build-operation-killer';
import { captureImpdLogs } from '../../../test-utils/platform/capture-impd-logs';
import { seedAwakeUntil } from '../../../test-utils/platform/seed-awake-until';
import { seedImpFact } from '../../../test-utils/platform/seed-imp-fact';
import { seedNoOperations } from '../../../test-utils/platform/seed-no-operations';
import { seedOperation } from '../../../test-utils/platform/seed-operation';
import { seedPidReleaseImp } from '../../../test-utils/platform/seed-pid-release-imp';
import { buildMockWakeParams } from '../../../test-utils/vm/build-mock-wake-params';
import { buildStubCpuCgroups } from '../../../test-utils/vm/build-stub-cpu-cgroups';
import { buildTestVmPaths } from '../../../test-utils/vm/build-test-vm-paths';
import { readSleepFiles } from '../../../test-utils/vm/read-sleep-files';
import { readSleepMeta } from '../../../test-utils/vm/read-sleep-meta';
import { seedRestoredSleep } from '../../../test-utils/vm/seed-restored-sleep';
import { seedSleepMeta } from '../../../test-utils/vm/seed-sleep-meta';
import { seedSpentSleepMemory } from '../../../test-utils/vm/seed-spent-sleep-memory';
import { readGroupRecord, writeGroupRecord } from '../../../vm/backends/firecracker/group-record';
import type { VmHandle } from '../../../vm/imps-contract/vm-handle';
import { SLEEP_KIND } from '../../../vm/runtime/sleep-params';
import { WAKE_KIND } from '../../../vm/runtime/wake-params';
import { usedMemoryFile } from '../../../vm/sleep/used-memory-file';
import { buildSleepStageKey } from '../../../vm/storage/build-sleep-stage-key';
import { buildSleepTag } from '../../files/build-sleep-tag';
import { createSleepMemory } from '../saved-memory/create-sleep-memory';
import { readLegacyVmPids } from './read-legacy-vm-pids';

async function setupTest(options: TestImpdOptions = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const next = { wrap: (db: ImpDatabase) => db };

  const ctx = await startTestImpd(stack, { wrapDatabase: (db) => next.wrap(db), ...options });

  // Restarts impd, which dies in the counted write of its start, and starts the next one. The dead
  // start never ends, so nothing can stop it, and the next one takes another port for its DNS.
  const restartTwice = async (cut: RestartCut) => {
    const killer = buildOperationKiller({
      stopAt: cut.stop,
      moment: cut.moment,
      everyTable: true,
    });

    next.wrap = killer.wrap;

    ignoreRejection(ctx.restartImpd(), 'impd dies in this start');

    await killer.stopped;

    await ctx.restartImpd(undefined, {
      env: { IMP_EGRESS_DNS_PORT: String(claimFreePorts(1).take()) },
    });
  };

  const interruptSleep = async () => {
    await ctx.createTestImage('ubuntu');

    await createReadyImp(ctx.client, { name: 'peer', memoryMib: 512 });
    await createReadyImp(ctx.client, { name: 'dev', memoryMib: 512 });

    const sleeping = ctx.fake.hold('sleep');

    ignoreRejection(ctx.client.imps.sleep({ name: 'dev' }), 'the test replaces impd during sleep');

    await sleeping.reached;

    const running = await readImpByName(ctx.db, 'dev');

    invariant(typeof running?.vmId === 'string');

    const pid = getStubPid(ctx.fake, running);

    await ctx.restartImpd(undefined, {
      env: {
        IMP_RAM_BUDGET_MIB: '700',
        IMP_WAKE_RESERVE_MIB: '512',
        IMP_WATCHDOG_ACTION: 'restart',
        IMP_WATCHDOG_TIMEOUT_S: '10',
      },
    });

    return { running, pid };
  };

  return Object.assign(ctx, { interruptSleep, restartTwice });
}

interface RestartCut {
  readonly stop: number;
  readonly moment: 'before-commit' | 'after-commit';
}

test('it keeps the snapshot of a sleeping imp whose group record a cut sleep left behind', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'dev' });

  // the kill came after the sleep's commit and before its record went
  mkdirSync(paths.runDir, { recursive: true });

  writeGroupRecord(paths, {
    impId: created.id,
    vmId: 'v_gone',
    jailUid: null,
    vmm: { pid: 2_000_000_000, startTicks: 1 },
    jailer: null,
    pageHandler: null,
    apiSocket: paths.apiSocket,
  });

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect({
    state: imp?.state,
    isMetaWhole: (await readSleepMeta(ctx.db, paths.impId)) !== null,
  }).toStrictEqual({
    state: 'sleeping',
    isMetaWhole: true,
  });
});

test('it spends the memory on a good wake, so a VM that dies later does not count as asleep', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'dev' });

  const asleep = (await readSleepMeta(ctx.db, paths.impId)) !== null;

  await ctx.client.imps.wake({ name: 'dev' });

  const woken = await readImpByName(ctx.db, 'dev');

  invariant(typeof woken?.vmId === 'string');

  ctx.fake.alive.delete(getStubPid(ctx.fake, woken));

  const read = await ctx.client.imps.get({ name: 'dev' });

  expect(asleep).toBeTrue();

  const sleptMeta = await readSleepMeta(ctx.db, paths.impId);

  expect(sleptMeta).toBeNull();
  expect(read.state).toBe('stopped');
});

test('it resumes a VM that an older impd’s cut sleep left paused, and removes the half-written files', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);
  const sleeping = ctx.fake.hold('sleep');

  ignoreRejection(
    ctx.client.imps.sleep({ name: 'dev' }),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await sleeping.reached;

  const running = await readImpByName(ctx.db, 'dev');

  // an older impd's sleep left no operation
  await seedNoOperations(ctx.db);

  invariant(typeof running?.vmId === 'string');
  mkdirSync(paths.snapshotDir, { recursive: true });

  mkdirSync(join(paths.snapshotDir, 'new-01a23d77-ae04-73ab-9ed9-a7fc5be64efa'), {
    recursive: true,
  });

  writeFileSync(
    join(paths.snapshotDir, 'new-01a23d77-ae04-73ab-9ed9-a7fc5be64efa', 'vmstate'),
    'partial',
  );

  writeFileSync(
    join(paths.snapshotDir, 'new-01a23d77-ae04-73ab-9ed9-a7fc5be64efa', 'mem'),
    'partial',
  );

  const paused = ctx.fake.readState(getStubPid(ctx.fake, running));
  const lines = captureImpdLogs();

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect(lines).toIncludeAllMembers([
    'INFO impd.imps imp=dev resumed the VM a cut sleep left paused',
    `INFO impd.imps imp=dev re-adopted firecracker VM ${String(imp?.vmId)}`,
    `WARNING impd.imps imp=dev could not read its boot id: ENOENT: no such file or directory, lstat '${paths.vsockSocket}'`,
  ]);

  expect(paused).toBe('Paused');
  expect(ctx.fake.readState(getStubPid(ctx.fake, running))).toBe('Running');
  expect(imp).toMatchObject({ state: 'running', vmId: running.vmId });

  expect(
    existsSync(join(paths.snapshotDir, 'new-01a23d77-ae04-73ab-9ed9-a7fc5be64efa')),
  ).toBeFalse();
});

test('it rolls back a sleep that impd died in the memory write, which resumes its VM and removes the half-written files', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);
  const sleeping = ctx.fake.hold('sleep');

  ignoreRejection(
    ctx.client.imps.sleep({ name: 'dev' }),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await sleeping.reached;

  const running = await readImpByName(ctx.db, 'dev');

  invariant(typeof running?.vmId === 'string');
  mkdirSync(paths.snapshotDir, { recursive: true });

  mkdirSync(join(paths.snapshotDir, 'new-01a23d77-ae04-73ab-9ed9-a7fc5be64efa'), {
    recursive: true,
  });

  writeFileSync(
    join(paths.snapshotDir, 'new-01a23d77-ae04-73ab-9ed9-a7fc5be64efa', 'vmstate'),
    'partial',
  );

  writeFileSync(
    join(paths.snapshotDir, 'new-01a23d77-ae04-73ab-9ed9-a7fc5be64efa', 'mem'),
    'partial',
  );

  const paused = ctx.fake.readState(getStubPid(ctx.fake, running));

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect(paused).toBe('Paused');
  expect(ctx.fake.readState(getStubPid(ctx.fake, running))).toBe('Running');
  expect(imp).toMatchObject({ state: 'running', vmId: running.vmId });

  expect(
    existsSync(join(paths.snapshotDir, 'new-01a23d77-ae04-73ab-9ed9-a7fc5be64efa')),
  ).toBeFalse();
});

test('it stops the VM of a rolled back sleep when it will not resume', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const sleeping = ctx.fake.hold('sleep');

  ignoreRejection(
    ctx.client.imps.sleep({ name: 'dev' }),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await sleeping.reached;

  const running = await readImpByName(ctx.db, 'dev');

  invariant(typeof running?.vmId === 'string');

  ctx.fake.queue('guestResume', 'fail');

  await ctx.restartImpd();

  expect(ctx.fake.alive.has(getStubPid(ctx.fake, running))).toBeFalse();
});

test('it parks the sleep and preserves the VM when rollback can neither resume nor stop it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const sleeping = ctx.fake.hold('sleep');

  ignoreRejection(
    ctx.client.imps.sleep({ name: 'dev' }),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await sleeping.reached;

  const running = await readImpByName(ctx.db, 'dev');

  invariant(typeof running?.vmId === 'string');

  ctx.fake.queue('guestResume', 'fail', 'fail', 'fail');
  ctx.fake.queue('stop', 'fail', 'fail', 'fail');

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');
  const operations = await ctx.client.operations.list();

  const sleep = operations.find((entry) => entry.kind === SLEEP_KIND);

  expect([imp?.state, imp?.vmId, sleep?.state, sleep?.impId]).toStrictEqual([
    running.state,
    running.vmId,
    'parked',
    running.id,
  ]);
});

test('it never limits the memory of a guest below its plugged memory while it finishes a cut sleep', async () => {
  const stub = buildStubCpuCgroups();

  const ctx = await setupTest({ cgroups: stub.cgroups });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, {
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 1024,
  });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  ctx.fake.guestMemory.set(paths.directory, {
    baseMib: 256,
    pluggedMib: 512,
    requestedMib: 512,
    usedMib: 100,
    unplugFloorMib: 0,
  });

  // the shrink fails, so the sleep keeps what the guest holds plugged
  ctx.fake.queue('plug', 'fail');

  const sleeping = ctx.fake.hold('sleep');

  ignoreRejection(
    ctx.client.imps.sleep({ name: 'dev' }),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await sleeping.reached;

  // a new process keeps no guest sizes in memory
  stub.forgetProcessState();

  stub.memoryMaxWrites.length = 0;

  await ctx.restartImpd();

  const writes = stub.memoryMaxWrites.filter((write) => write.impId === created.id);

  expect(writes).not.toBeEmpty();
  expect(writes).toSatisfyAll((write: (typeof writes)[number]) => write.guestMib >= 768);
});

test('it stops the imp with its out-of-memory error when the memory limit killed the VM in a sleep that impd died in', async () => {
  const stub = buildStubCpuCgroups();

  const ctx = await setupTest({ cgroups: stub.cgroups });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const sleeping = ctx.fake.hold('sleep');

  ignoreRejection(
    ctx.client.imps.sleep({ name: 'dev' }),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await sleeping.reached;

  const running = await readImpByName(ctx.db, 'dev');

  invariant(typeof running?.vmId === 'string');

  // the kill came during the memory write, which impd's death left unfinished
  stub.oomKills.set(created.id, 1);
  stub.forgetProcessState();
  ctx.fake.alive.delete(getStubPid(ctx.fake, running));

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp).toMatchObject({
    state: 'stopped',
    vmId: null,
    error: 'its memory limit killed firecracker',
  });
});

test('it writes the ID of a running imp that an older impd started into its row, and finds the same ID on the disk at the next start', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });
  const booted = await readImpByName(ctx.db, 'dev');

  invariant(typeof booted?.vmId === 'string');

  const bootedPid = getStubPid(ctx.fake, booted);
  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  const clearVmId = async () => {
    await seedPidReleaseImp(ctx.db, { id: created.id, pid: bootedPid });
    await runMigrations(ctx.db, REGISTERED_MIGRATIONS);
  };

  // an imp that an older impd booted has a pid in its row, and neither an ID nor a group record
  await clearVmId();

  rmSync(paths.groupFile);

  expect(readGroupRecord(paths)).toBeNull();

  await ctx.restartImpd();

  const first = await readImpByName(ctx.db, 'dev');

  const written = readGroupRecord(paths);

  // a row that holds no ID again leaves only the disk to say which ID the VM has
  await clearVmId();

  await ctx.restartImpd();

  const second = await readImpByName(ctx.db, 'dev');

  invariant(first?.vmId !== null && first?.vmId !== undefined);

  expect(ctx.fake.findPid(first.vmId)).toBe(bootedPid);
  expect(written?.vmId).toBe(first.vmId);
  expect(second?.vmId).toBe(first.vmId);
});

test('it adopts a running imp from a release with a pid column and no VM ID in the one start that drops the column', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });
  const booted = await readImpByName(ctx.db, 'dev');

  invariant(typeof booted?.vmId === 'string');

  const bootedPid = getStubPid(ctx.fake, booted);
  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  // the database as that release left it, before the migration that drops the column
  await seedPidReleaseImp(ctx.db, { id: created.id, pid: bootedPid });

  rmSync(paths.groupFile);

  // impd migrates the database, then adopts the VMs, in the one start
  await runMigrations(ctx.db, REGISTERED_MIGRATIONS);

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(typeof imp?.vmId === 'string');

  expect({ state: imp.state, pidOfVm: ctx.fake.findPid(imp.vmId) }).toStrictEqual({
    state: 'running',
    pidOfVm: bootedPid,
  });
});

test('it adopts no VM for a row from a release with a pid column whose pid is not the pid of its VM', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });
  const booted = await readImpByName(ctx.db, 'dev');

  invariant(typeof booted?.vmId === 'string');

  const bootedPid = getStubPid(ctx.fake, booted);
  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await seedPidReleaseImp(ctx.db, { id: created.id, pid: bootedPid + 4242 });

  rmSync(paths.groupFile);

  await runMigrations(ctx.db, REGISTERED_MIGRATIONS);

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect({
    state: imp?.state,
    vmId: imp?.vmId,
    isBootedAlive: ctx.fake.alive.has(bootedPid),
  }).toStrictEqual({ state: 'running', vmId: null, isBootedAlive: false });
});

test('it keeps no pid of an older release after the start that adopts its VMs', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });
  const booted = await readImpByName(ctx.db, 'dev');

  invariant(typeof booted?.vmId === 'string');

  await seedPidReleaseImp(ctx.db, { id: created.id, pid: getStubPid(ctx.fake, booted) });
  await runMigrations(ctx.db, REGISTERED_MIGRATIONS);

  await ctx.restartImpd();

  const legacyPids = await readLegacyVmPids(ctx.db);

  expect(legacyPids).toStrictEqual(new Map());
});

test('it adds one adopted event for a running imp that an older impd started, at each start', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });
  const booted = await readImpByName(ctx.db, 'dev');

  invariant(typeof booted?.vmId === 'string');

  await seedPidReleaseImp(ctx.db, { id: created.id, pid: getStubPid(ctx.fake, booted) });
  await runMigrations(ctx.db, REGISTERED_MIGRATIONS);

  const countAdopted = async () => {
    const read = await readImpEventsAfter(ctx.db, { after: 0, limit: 10_000 });

    invariant(read.kind === 'events');

    return read.events.filter(
      (event) =>
        event.ev === 'ImpChanged' && event.imp.id === created.id && event.reason === 'adopted',
    ).length;
  };

  const before = await countAdopted();

  await ctx.restartImpd();

  const afterFirst = await countAdopted();

  await ctx.restartImpd();

  const afterSecond = await countAdopted();

  expect([afterFirst - before, afterSecond - afterFirst]).toStrictEqual([1, 1]);
});

test('it adopts a VM a cut wake left running with its memory', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'dev' });

  const lease = await ctx.imps.guestNetwork.readImpLease(created.id);

  invariant(lease);

  const pid = ctx.fake.spawnOrphan({
    paths,
    vmId: 'v_wake',
    attachment: pickGuestNic(lease),
  });

  const lines = captureImpdLogs();

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');
  const broken = await readBrokenInvariants(ctx, true);

  expect(lines).toContain(
    `INFO impd.imps imp=dev adopted firecracker VM ${String(imp?.vmId)}, which a wake left`,
  );

  expect(imp).toMatchObject({ state: 'running' });
  expect(getStubPid(ctx.fake, imp ?? { vmId: null })).toBe(pid);

  const sleptMeta = await readSleepMeta(ctx.db, paths.impId);

  expect(sleptMeta).toBeNull();
  expect(broken).toBeEmpty();
});

test('it logs one event for the guest of a cut wake that goes on', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  ctx.fake.spawnOrphan({ paths: buildTestVmPaths(ctx.dataDir, created.id), state: 'Paused' });

  const head = await ctx.db.log.readHead();

  await ctx.restartImpd();

  const read = await readImpEventsAfter(ctx.db, { after: head, limit: 100 });

  invariant(read.kind === 'events');

  const changes = read.events.flatMap((event) =>
    event.ev === 'ImpChanged' ? [[event.imp.id, event.imp.state, event.reason]] : [],
  );

  expect(changes).toStrictEqual([[created.id, 'running', 'adopted']]);
});

test('it takes the sleep tag off the memory of a VM a cut wake left before it lets the guest run', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'dev' });

  ctx.fake.spawnOrphan({ paths, state: 'Paused' });

  const tagsAtResume: boolean[] = [];

  ctx.fake.setPace(async (step) => {
    if (step === 'resume') {
      tagsAtResume.push((await readSleepMeta(ctx.db, created.id)) !== null);
    }
  });

  await ctx.restartImpd();

  expect(tagsAtResume).toStrictEqual([false]);
});

test('it adopts the VM a cut wake left of an imp with a priority name into the kept RAM', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '2048');
  updateEnv('IMP_BOOT_RESERVE_PERCENT', '100');
  updateEnv('IMP_PRIORITY_RAM_MIB', '512');
  updateEnv('IMP_PRIORITY_IMPS', 'chat-*');

  const ctx = await setupTest({ env: readImpEnv() });

  await ctx.createTestImage('ubuntu');

  const created = await ctx.impd.imps.createImp({
    name: 'build-a',
    memoryMib: 512,
    priorityName: 'chat-notes',
  });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'build-a' });

  await createReadyImp(ctx.client, { name: 'agent-a', memoryMib: 768 });
  await createReadyImp(ctx.client, { name: 'agent-b', memoryMib: 768 });

  const heldAgentA = await ctx.client.imps.get({ name: 'agent-a' });

  await seedAwakeUntil(ctx.impd.tableCore, heldAgentA.id, ctx.now() + 600_000);

  const heldAgentB = await ctx.client.imps.get({ name: 'agent-b' });

  await seedAwakeUntil(ctx.impd.tableCore, heldAgentB.id, ctx.now() + 600_000);

  ctx.fake.spawnOrphan({ paths });

  await ctx.imps.matchImps();

  const imp = await readImpByName(ctx.db, 'build-a');

  expect(imp?.state).toBe('running');
});

test('it kills both VMs of a sleeping imp that a retried wake left, and drops the snapshot', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'dev' });

  const first = ctx.fake.spawnOrphan({ paths });
  const second = ctx.fake.spawnOrphan({ paths });

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect({
    first: ctx.fake.alive.has(first),
    second: ctx.fake.alive.has(second),
    state: imp?.state,
    hasSnapshot: (await readSleepMeta(ctx.db, paths.impId)) !== null,
  }).toStrictEqual({ first: false, second: false, state: 'stopped', hasSnapshot: false });
});

test('it sends a sleeping imp to error, and keeps the snapshot, when one of the two VMs a retried wake left will not die', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'dev' });

  const first = ctx.fake.spawnOrphan({ paths });
  const second = ctx.fake.spawnOrphan({ paths });

  // the stray fails its stop at adoption, and again when the reconcile stops the group
  ctx.fake.queue('stop', 'fail', 'fail');

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect({
    alive: [first, second].filter((pid) => ctx.fake.alive.has(pid)).length,
    state: imp?.state,
    hasSnapshot: (await readSleepMeta(ctx.db, paths.impId)) !== null,
  }).toStrictEqual({ alive: 1, state: 'error', hasSnapshot: true });
});

test('it keeps an imp whose stray will not die in error, with its snapshot, when a stop fails again', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'dev' });

  const first = ctx.fake.spawnOrphan({ paths });
  const second = ctx.fake.spawnOrphan({ paths });

  ctx.fake.queue('stop', 'fail', 'fail');

  await ctx.restartImpd();

  ctx.fake.queue('stop', 'fail');

  await expect(ctx.client.imps.stop({ name: 'dev' })).rejects.toThrow();

  const imp = await readImpByName(ctx.db, 'dev');

  expect({
    alive: [first, second].filter((pid) => ctx.fake.alive.has(pid)).length,
    state: imp?.state,
    hasSnapshot: (await readSleepMeta(ctx.db, paths.impId)) !== null,
  }).toStrictEqual({ alive: 1, state: 'error', hasSnapshot: true });
});

test('it writes the surviving VM into the row of an imp in error after a second restart, so a stop kills it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'dev' });

  const first = ctx.fake.spawnOrphan({ paths, vmId: 'v_first' });
  const second = ctx.fake.spawnOrphan({ paths, vmId: 'v_second' });

  ctx.fake.queue('stop', 'fail', 'fail');

  await ctx.restartImpd();

  // the row still names a VM that is long dead
  await seedImpFact(ctx.db, created.id, {
    kind: 'failed',
    error: 'could not stop',
    survivor: 'v_dead',
  });

  ctx.fake.queue('stop', 'fail');

  await ctx.restartImpd();

  const survivor = [first, second].find((pid) => ctx.fake.alive.has(pid));

  const held = await readImpByName(ctx.db, 'dev');

  invariant(survivor !== undefined);

  expect(held).toMatchObject({
    state: 'error',
    vmId: readGroupRecord(paths)?.vmId,
  });

  await ctx.client.imps.stop({ name: 'dev' });

  const stopped = await readImpByName(ctx.db, 'dev');

  expect({ isAlive: ctx.fake.alive.has(survivor), state: stopped?.state }).toStrictEqual({
    isAlive: false,
    state: 'stopped',
  });
});

test('it keeps the VM of an imp in error paused, so no guest writes its disk', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const sleeping = ctx.fake.hold('sleep');

  ignoreRejection(
    ctx.client.imps.sleep({ name: 'dev' }),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await sleeping.reached;

  const running = await readImpByName(ctx.db, 'dev');

  invariant(typeof running?.vmId === 'string');

  await seedImpFact(ctx.db, running.id, {
    kind: 'failed',
    error: 'impd could not stop it',
    survivor: running.vmId,
  });

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect({
    guest: ctx.fake.readState(getStubPid(ctx.fake, running)),
    state: imp?.state,
  }).toStrictEqual({
    guest: 'Paused',
    state: 'error',
  });
});

test('it sends a sleeping imp to error, with its snapshot, when a VM a cut wake left before its load will not die', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'dev' });

  const pid = ctx.fake.spawnOrphan({ paths, state: 'Not started', vmId: 'v_cut' });

  ctx.fake.queue('stop', 'fail');

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect({
    isAlive: ctx.fake.alive.has(pid),
    hasSnapshot: (await readSleepMeta(ctx.db, paths.impId)) !== null,
    imp: { state: imp?.state, vmId: imp?.vmId },
  }).toStrictEqual({
    isAlive: true,
    hasSnapshot: true,
    imp: { state: 'error', vmId: 'v_cut' },
  });
});

test('it kills a VM that only the process scan shows, when its imp has no row and no directory', async () => {
  const ctx = await setupTest();

  const pid = ctx.fake.spawnOrphan({ paths: buildTestVmPaths(ctx.dataDir, 'ghost') });

  await ctx.restartImpd();

  expect(ctx.fake.alive.has(pid)).toBeFalse();
});

test('it kills a VM a cut wake left before its load, and keeps the snapshot', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'dev' });

  const pid = ctx.fake.spawnOrphan({ paths, state: 'Not started' });

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect(ctx.fake.alive.has(pid)).toBeFalse();
  expect(imp?.state).toBe('sleeping');

  const sleptMeta = await readSleepMeta(ctx.db, paths.impId);

  expect(sleptMeta).not.toBeNull();
});

test('it kills a VM a cut wake left whose agent does not answer, so the imp boots cold', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'dev' });

  const pid = ctx.fake.spawnOrphan({ paths });

  ctx.fake.queue('agentReady', 'fail');

  const lines = captureImpdLogs();

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');
  const broken = await readBrokenInvariants(ctx, true);

  expect(lines).toContain(
    'WARNING impd.imps imp=dev cannot adopt the VM a wake left: the agent did not answer after the load; it boots cold next',
  );

  expect(ctx.fake.alive.has(pid)).toBeFalse();
  expect(imp?.state).toBe('stopped');

  const sleptMeta = await readSleepMeta(ctx.db, paths.impId);

  expect(sleptMeta).toBeNull();
  expect(broken).toBeEmpty();
});

test('it keeps the snapshot held but untagged, and the imp in error, when the VM of a wake with no agent will not die', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'dev' });

  const pid = ctx.fake.spawnOrphan({ paths, vmId: 'v_cut' });

  ctx.fake.queue('agentReady', 'fail');
  ctx.fake.queue('stop', 'fail');

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect({
    isAlive: ctx.fake.alive.has(pid),
    isKept: (await readSleepFiles(ctx, paths.impId)) !== null,
    isLoadable: (await readSleepMeta(ctx.db, paths.impId)) !== null,
    imp: { state: imp?.state, vmId: imp?.vmId },
  }).toStrictEqual({
    isAlive: true,
    isKept: true,
    isLoadable: false,
    imp: { state: 'error', vmId: 'v_cut' },
  });
});

test('it kills a VM a cut wake left with another agent than the snapshot recorded', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'dev' });

  const meta = await readSleepMeta(ctx.db, paths.impId);

  invariant(meta);

  await seedSleepMeta(ctx.db, paths.impId, { ...meta, agentVersion: '0.0.1' });

  const pid = ctx.fake.spawnOrphan({ paths });

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect(ctx.fake.alive.has(pid)).toBeFalse();
  expect(imp?.state).toBe('stopped');
});

test('it kills a second VM on a running imp socket, and keeps the one on the record', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  const running = await readImpByName(ctx.db, 'dev');

  invariant(typeof running?.vmId === 'string');

  const second = ctx.fake.spawnOrphan({ paths });
  const lines = captureImpdLogs();

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect(lines).toContainEqual(
    expect.stringMatching(/^INFO impd\.imps imp=dev killed a firecracker VM that no record owns$/u),
  );

  expect(ctx.fake.alive.has(second)).toBeFalse();
  expect(ctx.fake.alive.has(getStubPid(ctx.fake, running))).toBeTrue();
  expect(imp).toMatchObject({ state: 'running', vmId: running.vmId });

  // the record on the disk still names the imp's own VM, not the one that was stopped
  expect(readGroupRecord(paths)).toMatchObject({
    vmm: { pid: getStubPid(ctx.fake, running) },
    vmId: running.vmId,
  });
});

test('it sends the imp to error, with its own VM on the row, and logs why, when a second VM on its socket will not die', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  const running = await readImpByName(ctx.db, 'dev');

  invariant(typeof running?.vmId === 'string');

  const second = ctx.fake.spawnOrphan({ paths });

  ctx.fake.queue('stop', 'fail');

  const lines = captureImpdLogs();

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  const warning = new RegExp(
    `^WARNING impd\\.imps imp=dev could not kill a VM that no record owns: firecracker ${String(second)} survived SIGKILL$`,
    'u',
  );

  expect(lines).toContainEqual(expect.stringMatching(warning));
  expect(ctx.fake.alive.has(second)).toBeTrue();
  expect(imp).toMatchObject({ state: 'error', vmId: running.vmId });
});

test('it kills a VM only /proc shows after a start cut before its pid file', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.stop({ name: 'dev' });

  const pid = ctx.fake.spawnOrphan({ paths, pidFile: false });

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect(ctx.fake.alive.has(pid)).toBeFalse();
  expect(imp?.state).toBe('stopped');
});

test('it kills a VM on the socket of an imp with no record', async () => {
  const ctx = await setupTest();

  const gone = buildTestVmPaths(ctx.dataDir, 'gone');

  mkdirSync(gone.runDir, { recursive: true });
  writeFileSync(gone.disk, 'disk');

  const pid = ctx.fake.spawnOrphan({ paths: gone });

  await ctx.restartImpd();

  expect(ctx.fake.alive.has(pid)).toBeFalse();
});

test('it never kills a VM on a socket outside the data dir', async () => {
  const ctx = await setupTest();

  const foreign = ctx.fake.spawnOrphan({ paths: buildTestVmPaths('/elsewhere', 'gone') });

  await ctx.restartImpd();

  expect(ctx.fake.alive.has(foreign)).toBeTrue();
});

test('it leaves the imp stopped, never on the old snapshot, after a wake of an older impd cut during its load with no VM left', async () => {
  const ctx = await setupTest({ frozenClockMs: Date.UTC(2026, 4, 8) });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  await seedSpentSleepMemory(ctx, created.id);

  ctx.advance(100);

  const lines = captureImpdLogs();

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');
  const broken = await readBrokenInvariants(ctx, true);

  expect(lines).toContain(
    'INFO impd.imps imp=dev a wake was cut and its VM is gone; it boots cold next',
  );

  expect(imp?.state).toBe('stopped');
  expect(imp?.diskChangedAtMs).toBe(ctx.now());

  const sleptFiles = await readSleepFiles(ctx, created.id);

  expect(sleptFiles).toBeNull();
  expect(broken).toBeEmpty();
});

test('it finishes a wake that a restart cut during its launch, and marks no memory as spent', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'dev' });

  const waking = ctx.fake.hold('wake');

  ignoreRejection(
    ctx.client.imps.wake({ name: 'dev' }),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await waking.reached;

  const metaMidLoad = await readSleepMeta(ctx.db, paths.impId);

  // the restart runs the cut wake to its end, which waits on the hold the new process meets again
  const restarting = ctx.restartImpd();

  waking.release();

  await restarting;

  const imp = await readImpByName(ctx.db, 'dev');
  const broken = await readBrokenInvariants(ctx, true);

  expect(metaMidLoad).not.toBeNull();
  expect(imp?.state).toBe('running');
  expect(broken).toBeEmpty();
});

test('it ignores a VM forged on a sleeping imp socket from another jail, and keeps the snapshot', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const evil = await createReadyImp(ctx.client, { name: 'evil' });
  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'dev' });

  const attacker = await readImpByName(ctx.db, 'evil');

  invariant(typeof attacker?.jailUid === 'number');

  const forged = ctx.fake.spawnOrphan({
    paths,
    owner: { uid: attacker.jailUid, cgroup: `/imps/${evil.id}` },
  });

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp?.state).toBe('sleeping');

  const sleptMeta = await readSleepMeta(ctx.db, paths.impId);

  expect(sleptMeta).not.toBeNull();
  expect(ctx.fake.alive.has(forged)).toBeTrue();
  expect(ctx.fake.stops.map((stop) => stop.pid)).not.toContain(forged);
});

test('it does not kill a VM forged on a running imp socket from another jail as its orphan', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const evil = await createReadyImp(ctx.client, { name: 'evil' });
  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  const attacker = await readImpByName(ctx.db, 'evil');
  const running = await readImpByName(ctx.db, 'dev');

  invariant(typeof attacker?.jailUid === 'number');
  invariant(typeof running?.vmId === 'string');

  const forged = ctx.fake.spawnOrphan({
    paths,
    owner: { uid: attacker.jailUid, cgroup: `/imps/${evil.id}` },
  });

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp).toMatchObject({ state: 'running', vmId: running.vmId });
  expect(ctx.fake.alive.has(getStubPid(ctx.fake, running))).toBeTrue();
  expect(ctx.fake.stops).toBeEmpty();
  expect(ctx.fake.alive.has(forged)).toBeTrue();
});

test('it adopts a jailed VM a cut wake left by its own uid', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'dev' });

  const dev = await readImpByName(ctx.db, 'dev');

  invariant(typeof dev?.jailUid === 'number');

  const byUid = ctx.fake.spawnOrphan({ paths, owner: { uid: dev.jailUid, cgroup: '/init' } });

  await ctx.restartImpd();

  const adopted = await readImpByName(ctx.db, 'dev');

  expect(adopted).toMatchObject({ state: 'running' });
  expect(getStubPid(ctx.fake, adopted ?? { vmId: null })).toBe(byUid);
});

test('it adopts a jailed VM a cut wake left by its own cgroup', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'box' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'box' });

  const byCgroup = ctx.fake.spawnOrphan({
    paths,
    owner: { uid: null, cgroup: `/imps/${created.id}` },
  });

  await ctx.restartImpd();

  const adopted = await readImpByName(ctx.db, 'box');

  expect(adopted).toMatchObject({ state: 'running' });
  expect(getStubPid(ctx.fake, adopted ?? { vmId: null })).toBe(byCgroup);
});

test('it does not kill a VM forged from another jail on the socket of an imp with no record', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const evil = await createReadyImp(ctx.client, { name: 'evil' });
  const attacker = await readImpByName(ctx.db, 'evil');

  invariant(typeof attacker?.jailUid === 'number');

  const gone = buildTestVmPaths(ctx.dataDir, 'gone');

  mkdirSync(gone.runDir, { recursive: true });
  writeFileSync(gone.disk, 'disk');

  const forged = ctx.fake.spawnOrphan({
    paths: gone,
    owner: { uid: attacker.jailUid, cgroup: `/imps/${evil.id}` },
  });

  await ctx.restartImpd();

  expect(ctx.fake.alive.has(forged)).toBeTrue();
});

test('it kills a VM in the cgroup of an imp with no record', async () => {
  const ctx = await setupTest();

  const gone = buildTestVmPaths(ctx.dataDir, 'gone');

  mkdirSync(gone.runDir, { recursive: true });
  writeFileSync(gone.disk, 'disk');

  const jailed = ctx.fake.spawnOrphan({
    paths: gone,
    owner: { uid: 900_123, cgroup: '/imps/gone' },
  });

  await ctx.restartImpd();

  expect(ctx.fake.alive.has(jailed)).toBeFalse();
});

test('it stops an imp whose recycled pid another jail forged, and leaves that process alone', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const evil = await createReadyImp(ctx.client, { name: 'evil' });

  await createReadyImp(ctx.client, { name: 'dev' });

  const attacker = await readImpByName(ctx.db, 'evil');
  const running = await readImpByName(ctx.db, 'dev');

  invariant(typeof attacker?.jailUid === 'number');
  invariant(typeof running?.vmId === 'string');

  ctx.fake.setOwner(getStubPid(ctx.fake, running), {
    uid: attacker.jailUid,
    cgroup: `/imps/${evil.id}`,
  });

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp).toMatchObject({ state: 'stopped', vmId: null });
  expect(ctx.fake.alive.has(getStubPid(ctx.fake, running))).toBeTrue();
});

test('it removes the orphan jails before the orphan cgroups, so a cut-short build leaves its cgroup empty', async () => {
  const stub = buildStubCpuCgroups();
  const order: { sweeps: string[] } = { sweeps: [] };

  const ctx = await setupTest({
    cgroups: {
      ...stub.cgroups,
      removeOrphans: (impIds) => {
        order.sweeps.push('cgroups');

        return stub.cgroups.removeOrphans(impIds);
      },
    },
  });

  order.sweeps = ctx.fake.sweeps;

  await ctx.restartImpd();

  expect(ctx.fake.sweeps).toStrictEqual(['jails', 'jails', 'cgroups']);
});

test('it removes the cgroup of an imp with no record, and logs it', async () => {
  const stub = buildStubCpuCgroups();

  const ctx = await setupTest({ cgroups: stub.cgroups });

  stub.cgroups.setup('gone', { limit: null, weight: 100 }, 512);

  const lines = captureImpdLogs();

  await ctx.restartImpd();

  expect(lines).toContain('INFO impd.cgroup removed the cgroup of imp gone: no imp has that id');
});

test('it removes the jail of an imp with no record, and logs it', async () => {
  const ctx = await setupTest();

  ctx.fake.orphanJails.add('gone');

  const lines = captureImpdLogs();

  await ctx.restartImpd();

  expect(lines).toContain('INFO impd.jail removed the jail of imp gone: no imp has that id');
});

test('it keeps the imp running, and logs why, when the VM that an older impd’s cut sleep left paused will not resume', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const sleeping = ctx.fake.hold('sleep');

  ignoreRejection(
    ctx.client.imps.sleep({ name: 'dev' }),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await sleeping.reached;

  const running = await readImpByName(ctx.db, 'dev');

  // an older impd's sleep left no operation
  await seedNoOperations(ctx.db);

  invariant(typeof running?.vmId === 'string');

  ctx.fake.queue('resume', 'fail');

  const lines = captureImpdLogs();

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect(lines).toContain(
    'WARNING impd.imps imp=dev could not resume its paused VM: resume failed',
  );

  expect(ctx.fake.readState(getStubPid(ctx.fake, running))).toBe('Paused');
  expect(imp).toMatchObject({ state: 'running', vmId: running.vmId });
});

test('it counts a paused VM’s measured RAM before resuming it after a cut sleep', async () => {
  const readings = new Map<string, number>();

  const readRam = (handle: VmHandle) =>
    Promise.resolve({ ramMib: readings.get(handle.vmId) ?? 0, hugetlbMib: 0 });

  const ctx = await setupTest({
    boundaries: { host: { readVmRam: readRam, readResidentRam: readRam } },
  });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'peer', memoryMib: 512 });
  await createReadyImp(ctx.client, { name: 'dev', memoryMib: 1024 });

  const sleeping = ctx.fake.hold('sleep');

  ignoreRejection(ctx.client.imps.sleep({ name: 'dev' }), 'the test restarts impd during sleep');

  await sleeping.reached;

  const peer = await readImpByName(ctx.db, 'peer');
  const dev = await readImpByName(ctx.db, 'dev');

  invariant(typeof peer?.vmId === 'string' && peer.vmId !== '');
  invariant(typeof dev?.vmId === 'string' && dev.vmId !== '');

  const pid = getStubPid(ctx.fake, dev);

  readings.set(peer.vmId, 400);
  readings.set(dev.vmId, 800);

  await ctx.restartImpd(undefined, {
    env: { IMP_RAM_BUDGET_MIB: '1024', IMP_WAKE_RESERVE_MIB: '256' },
  });

  expect(ctx.fake.readState(pid)).toBe('Paused');

  await ctx.client.imps.stop({ name: 'peer', force: true });
  await ctx.tickers.fire('governor');

  expect(ctx.fake.readState(pid)).toBe('Running');
});

test('it resumes a paused guest once its peer releases RAM without another impd restart', async () => {
  const ctx = await setupTest({ frozenClockMs: Date.UTC(2026, 3, 21) });
  const trial = await ctx.interruptSleep();

  expect(ctx.fake.readState(trial.pid)).toBe('Paused');
  expect(ctx.imps.isImpBusy(trial.running.id)).toBeTrue();

  const admit = spyOn(ctx.governor, 'admit');

  onTestFinished(() => {
    admit.mockRestore();
  });

  const watchdog = ctx.impd.watchdog;

  invariant(watchdog);

  watchdog.follow(trial.running, { kind: 'silent' });

  await ctx.tickers.fire('governor');
  await ctx.tickers.fire('idle');

  ctx.advance(11_000);

  await ctx.tickers.fire('governor');
  await ctx.tickers.fire('idle');
  await watchdog.settle();

  const seen = await ctx.impd.tableCore.readViewImps([trial.running.id]);
  const fields = await watchdog.impFields.read(seen);

  expect(ctx.fake.readState(trial.pid)).toBe('Paused');
  expect(admit).toHaveBeenCalledTimes(2);
  expect([...fields.values()]).toStrictEqual([{}]);

  const peer = await readImpByName(ctx.db, 'peer');

  expect(peer?.state).toBe('running');

  await ctx.client.imps.stop({ name: 'peer', force: true });
  await ctx.tickers.fire('governor');
  await ctx.tickers.fire('governor');

  expect(admit).toHaveBeenCalledTimes(3);
  expect(ctx.fake.readState(trial.pid)).toBe('Running');
  expect(ctx.imps.isImpBusy(trial.running.id)).toBeFalse();

  const resumed = await readImpByName(ctx.db, 'dev');

  expect(resumed?.vmId).toBe(trial.running.vmId);
});

test('it forgets a paused guest replaced before the next admission pass', async () => {
  const ctx = await setupTest({ frozenClockMs: Date.UTC(2026, 3, 21) });
  const trial = await ctx.interruptSleep();

  expect(ctx.imps.isImpBusy(trial.running.id)).toBeTrue();

  await ctx.client.imps.stop({ name: 'dev', force: true });
  await ctx.client.imps.stop({ name: 'peer', force: true });
  await ctx.client.imps.start({ name: 'dev' });

  const next = await readImpByName(ctx.db, 'dev');

  invariant(typeof next?.vmId === 'string');

  await ctx.tickers.fire('governor');

  expect(ctx.fake.alive.has(trial.pid)).toBeFalse();
  expect(next.vmId).not.toBe(trial.running.vmId);
  expect(ctx.fake.readState(getStubPid(ctx.fake, next))).toBe('Running');
  expect(ctx.imps.isImpBusy(trial.running.id)).toBeFalse();
});

test('it forgets a paused guest removed before the next admission pass', async () => {
  const ctx = await setupTest({ frozenClockMs: Date.UTC(2026, 3, 21) });
  const trial = await ctx.interruptSleep();

  expect(ctx.imps.isImpBusy(trial.running.id)).toBeTrue();

  await ctx.client.imps.remove({ name: 'dev' });
  await ctx.tickers.fire('governor');

  expect(ctx.fake.alive.has(trial.pid)).toBeFalse();

  const removed = await readImpByName(ctx.db, 'dev');

  expect(removed).toBeUndefined();
  expect(ctx.imps.isImpBusy(trial.running.id)).toBeFalse();
});

test('it keeps the VM a cut sleep left paused, paused, when admission refuses its RAM', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '4096');
  updateEnv('IMP_WAKE_RESERVE_MIB', '8192');

  const ctx = await setupTest({ env: readImpEnv() });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const sleeping = ctx.fake.hold('sleep');

  ignoreRejection(
    ctx.client.imps.sleep({ name: 'dev' }),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await sleeping.reached;

  const running = await readImpByName(ctx.db, 'dev');

  invariant(typeof running?.vmId === 'string');

  const lines = captureImpdLogs();

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect(lines).toContainEqual(
    expect.toStartWith('WARNING impd.imps imp=dev could not admit its paused VM'),
  );

  expect(ctx.fake.readState(getStubPid(ctx.fake, running))).toBe('Paused');
  expect(imp).toMatchObject({ state: 'running', vmId: running.vmId });
});

test('it stops the VM that the pid file of a running imp with no VM ID does not name, and leaves the row with no ID', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });
  const booted = await readImpByName(ctx.db, 'dev');

  invariant(typeof booted?.vmId === 'string');

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await seedImpFact(ctx.db, created.id, {
    kind: 'stopped',
    how: 'vm-gone',
    awakeUntil: new Date(0),
    oom: false,
    fault: null,
  });

  await seedImpFact(ctx.db, created.id, { kind: 'running', how: 'adopted', vmID: null });

  rmSync(paths.groupFile);

  // the VM that the row's imp started is gone, and another one holds its socket
  ctx.fake.alive.delete(getStubPid(ctx.fake, booted));

  const stray = ctx.fake.spawnOrphan({ paths, pidFile: false });

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect({ isStrayAlive: ctx.fake.alive.has(stray), vmId: imp?.vmId }).toStrictEqual({
    isStrayAlive: false,
    vmId: null,
  });
});

test('it lists an imp whose lost VM will not stop as in error, with its handle, and lists the others', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await createReadyImp(ctx.client, { name: 'other' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  const running = await readImpByName(ctx.db, 'dev');

  invariant(typeof running?.vmId === 'string');

  ctx.fake.alive.delete(getStubPid(ctx.fake, running));
  ctx.fake.spawnOrphan({ paths });
  ctx.fake.queue('stop', 'fail');

  await ctx.impd.idle.runCheck();

  const listed = await ctx.client.imps.list();

  expect(listed.map((imp) => ({ name: imp.name, state: imp.state }))).toIncludeSameMembers([
    { name: 'dev', state: 'error' },
    { name: 'other', state: 'running' },
  ]);

  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp?.vmId).toBe(running.vmId);
});

test('it keeps a paused VM paused, and the imp in error with its group, when a second VM on its socket will not die', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);
  const sleeping = ctx.fake.hold('sleep');

  ignoreRejection(
    ctx.client.imps.sleep({ name: 'dev' }),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await sleeping.reached;

  const running = await readImpByName(ctx.db, 'dev');

  invariant(typeof running?.vmId === 'string');

  ctx.fake.spawnOrphan({ paths, state: 'Paused' });
  ctx.fake.queue('stop', 'fail');

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect({ guest: ctx.fake.readState(getStubPid(ctx.fake, running)), imp }).toMatchObject({
    guest: 'Paused',
    imp: { state: 'error', vmId: readGroupRecord(paths)?.vmId },
  });
});

test('it keeps a paused VM paused, and the imp in error with its group, when a second VM on its socket answers Running and will not die', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);
  const sleeping = ctx.fake.hold('sleep');

  ignoreRejection(
    ctx.client.imps.sleep({ name: 'dev' }),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await sleeping.reached;

  const running = await readImpByName(ctx.db, 'dev');

  invariant(typeof running?.vmId === 'string');

  ctx.fake.spawnOrphan({ paths, state: 'Running' });
  ctx.fake.queue('stop', 'fail');

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect({ guest: ctx.fake.readState(getStubPid(ctx.fake, running)), imp }).toMatchObject({
    guest: 'Paused',
    imp: { state: 'error', vmId: readGroupRecord(paths)?.vmId },
  });
});

test('it stops a VM whose ID no imp row and no open operation holds', async () => {
  const ctx = await setupTest();

  const pid = ctx.fake.spawnOrphan({
    paths: buildTestVmPaths(ctx.dataDir, 'ghost'),
    vmId: 'v_unheld',
  });

  await ctx.imps.matchImps();

  expect(ctx.fake.alive.has(pid)).toBeFalse();
});

test.each(['queued', 'undoing'] as const)(
  'it keeps a VM whose ID a %s operation holds in its params',
  async (state) => {
    const ctx = await setupTest();

    const pid = ctx.fake.spawnOrphan({
      paths: buildTestVmPaths(ctx.dataDir, 'ghost'),
      vmId: 'v_held',
    });

    await seedOperation(ctx.db, {
      kind: 'vm.boot',
      params: { vmId: 'v_held' },
      targetId: 'ghost',
      state,
      nowMs: ctx.now(),
    });

    await ctx.imps.matchImps();

    expect(ctx.fake.alive.has(pid)).toBeTrue();
  },
);

test('it stops a VM whose operation has ended', async () => {
  const ctx = await setupTest();

  const pid = ctx.fake.spawnOrphan({
    paths: buildTestVmPaths(ctx.dataDir, 'ghost'),
    vmId: 'v_ended',
  });

  await seedOperation(ctx.db, {
    kind: 'vm.boot',
    params: { vmId: 'v_ended' },
    targetId: 'ghost',
    state: 'ended',
    nowMs: ctx.now(),
  });

  await ctx.imps.matchImps();

  expect(ctx.fake.alive.has(pid)).toBeFalse();
});

test('it keeps a VM that an undoing operation holds, though its imp row names no VM', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.stop({ name: 'dev' });

  const pid = ctx.fake.spawnOrphan({
    paths: buildTestVmPaths(ctx.dataDir, created.id),
    vmId: 'v_held',
  });

  await seedOperation(ctx.db, {
    kind: 'vm.boot',
    params: { vmId: 'v_held' },
    targetId: created.id,
    state: 'undoing',
    nowMs: ctx.now(),
  });

  await ctx.imps.matchImps();

  expect(ctx.fake.alive.has(pid)).toBeTrue();
});

test('it sends a sleeping imp to error, with the VM of a wake that recovery could not undo', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'dev' });

  const pid = ctx.fake.spawnOrphan({ paths, vmId: 'v_survivor' });

  await seedOperation(ctx.db, {
    kind: WAKE_KIND,
    params: buildMockWakeParams({ vmId: 'v_survivor', impId: created.id }),
    targetId: created.id,
    state: 'undoing',
    nowMs: ctx.now(),
  });

  await ctx.imps.matchImps();

  const imp = await readImpByName(ctx.db, 'dev');

  expect({ isAlive: ctx.fake.alive.has(pid), state: imp?.state, vmId: imp?.vmId }).toStrictEqual({
    isAlive: true,
    state: 'error',
    vmId: 'v_survivor',
  });
});

test('it sends a sleeping imp to error, with the VM of a wake from an earlier impd that recovery could not undo', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'dev' });

  const pid = ctx.fake.spawnOrphan({ paths, vmId: 'v_survivor' });

  await seedOperation(ctx.db, {
    kind: WAKE_KIND,
    params: {
      vmId: 'v_survivor',
      impId: created.id,
      slot: 1,
      cpu: { limit: null, weight: 100 },
      memoryMib: 256,
      jailUid: null,
      readOnlyFiles: [],
      hugePages: null,
      memoryCreatedAt: 1_700_000_000_000,
      expectedAgentVersion: null,
    },
    targetId: created.id,
    state: 'undoing',
    nowMs: ctx.now(),
  });

  await ctx.imps.matchImps();

  const imp = await readImpByName(ctx.db, 'dev');

  expect({ isAlive: ctx.fake.alive.has(pid), state: imp?.state, vmId: imp?.vmId }).toStrictEqual({
    isAlive: true,
    state: 'error',
    vmId: 'v_survivor',
  });
});

test('it sends a running imp to error, with the VM of a sleep from an earlier impd that recovery could not undo', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });
  const running = await readImpByName(ctx.db, 'dev');

  invariant(typeof running?.vmId === 'string');

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await seedOperation(ctx.db, {
    kind: SLEEP_KIND,
    params: {
      vmId: running.vmId,
      impId: created.id,
      slot: running.slot,
      cpu: { limit: null, weight: 100 },
      memoryMib: 256,
      jailUid: null,
      target: {
        snapshotDir: paths.snapshotDir,
        vmstate: paths.vmstate,
        memFile: paths.memFile,
        memTouched: paths.memTouched,
        snapshotMeta: paths.snapshotMeta,
      },
      pluggedMib: null,
      commit: null,
    },
    targetId: created.id,
    state: 'undoing',
    nowMs: ctx.now(),
  });

  await ctx.imps.matchImps();

  const imp = await readImpByName(ctx.db, 'dev');

  expect({ state: imp?.state, vmId: imp?.vmId }).toStrictEqual({
    state: 'error',
    vmId: running.vmId,
  });
});

test('it keeps a running imp running, with its VM, when a capture of its memory that recovery could not undo left the VM running', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });
  const running = await readImpByName(ctx.db, 'dev');

  invariant(typeof running?.vmId === 'string');

  await seedOperation(ctx.db, {
    kind: CAPTURE_KIND,
    params: {
      kind: 'template',
      id: 'tpl-saved',
      impID: created.id,
      holds: [{ holder: ctx.impd.forkHold.holder, label: null }],
      diskBytes: running.diskBytes,
      isHidden: true,
      memory: {
        vmId: running.vmId,
        impId: created.id,
        slot: running.slot,
        cpu: { limit: null, weight: 100 },
        memoryMib: 256,
        jailUid: null,
        base: null,
        pluggedMib: null,
        trigger: 'memory fork',
        meta: {},
      },
    },
    targetId: created.id,
    state: 'undoing',
    nowMs: ctx.now(),
  });

  await ctx.imps.matchImps();

  const imp = await readImpByName(ctx.db, 'dev');

  expect({
    state: imp?.state,
    vmId: imp?.vmId,
    vm: ctx.fake.readState(getStubPid(ctx.fake, running)),
  }).toStrictEqual({
    state: 'running',
    vmId: running.vmId,
    vm: 'Running',
  });
});

test('it stops the VM that a boot left beside a sleeping imp, and leaves the imp stopped', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'dev' });

  // the boot finished, and impd stopped before the row named its VM
  const pid = ctx.fake.spawnOrphan({ paths, vmId: 'v_cold' });

  await seedOperation(ctx.db, {
    kind: 'vm.boot',
    params: { vmId: 'v_cold' },
    targetId: created.id,
    state: 'ended',
    nowMs: ctx.now(),
  });

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect({ isAlive: ctx.fake.alive.has(pid), state: imp?.state, vmId: imp?.vmId }).toStrictEqual({
    isAlive: false,
    state: 'stopped',
    vmId: null,
  });
});

test.each(['queued', 'undoing'] as const)(
  'it keeps a VM whose ID a %s wake holds in its params',
  async (state) => {
    const ctx = await setupTest();

    const pid = ctx.fake.spawnOrphan({
      paths: buildTestVmPaths(ctx.dataDir, 'ghost'),
      vmId: 'v_woken',
    });

    await seedOperation(ctx.db, {
      kind: WAKE_KIND,
      params: { vmId: 'v_woken' },
      targetId: 'ghost',
      state,
      nowMs: ctx.now(),
    });

    await ctx.imps.matchImps();

    expect(ctx.fake.alive.has(pid)).toBeTrue();
  },
);

test('it leaves the imp stopped, and removes its memory, when a guest resumed from that memory', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  await seedSpentSleepMemory(ctx, created.id);

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect({
    state: imp?.state,
    isMemoryOnDisk: (await readSleepFiles(ctx, created.id)) !== null,
  }).toStrictEqual({
    state: 'stopped',
    isMemoryOnDisk: false,
  });
});

test('it boots an imp cold when a restored database puts it back to sleep on memory that a guest has used', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });

  const woken = await readImpByName(ctx.db, 'dev');

  invariant(typeof woken?.vmId === 'string');

  ctx.fake.alive.delete(getStubPid(ctx.fake, woken));

  await seedRestoredSleep(ctx, created.id);

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect({
    state: imp?.state,
    isMemoryOnDisk: (await readSleepFiles(ctx, created.id)) !== null,
  }).toStrictEqual({
    state: 'stopped',
    isMemoryOnDisk: false,
  });
});

test('it adopts the running VM of an imp that a restored database puts back to sleep', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });

  const woken = await readImpByName(ctx.db, 'dev');

  await seedRestoredSleep(ctx, created.id);

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect({
    state: imp?.state,
    vmId: imp?.vmId,
    hasOldMemory: (await readSleepFiles(ctx, created.id)) !== null,
  }).toStrictEqual({ state: 'running', vmId: woken?.vmId, hasOldMemory: false });
});

test('it marks the memory of a paused VM that it adopts after a cut wake took the tag off', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  await seedSpentSleepMemory(ctx, created.id);

  ctx.fake.spawnOrphan({ paths: buildTestVmPaths(ctx.dataDir, created.id), state: 'Paused' });

  await ctx.restartImpd();

  const files = await readSleepFiles(ctx, created.id);

  invariant(files);

  expect(usedMemoryFile.probe(files.memFile)).toBeTrue();
});

test('it boots an imp cold when a restored database puts it back to sleep on memory that it dropped', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const memory = createSleepMemory({ ...ctx, disk: ctx.impd.disk });

  const record = await memory.read(created.id);

  invariant(record);

  await memory.drop(created.id);

  // the tag as the copy from before the drop has it
  await ctx.artifacts.holdArtifact(record.artifact.id, { tag: buildSleepTag(created.id) });
  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp?.state).toBe('stopped');
});

test('it boots an imp cold when a restored database names used memory and a VM that never loaded one is left', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const files = await readSleepFiles(ctx, created.id);

  invariant(files);

  usedMemoryFile.write(files.memFile);

  ctx.fake.spawnOrphan({
    paths: buildTestVmPaths(ctx.dataDir, created.id),
    state: 'Not started',
  });

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp?.state).toBe('stopped');
});

test('it boots an imp cold when admission refuses its paused VM and a guest has used its memory', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev', memoryMib: 512 });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'dev' });

  const files = await readSleepFiles(ctx, created.id);

  invariant(files);

  usedMemoryFile.write(files.memFile);
  ctx.fake.spawnOrphan({ paths, state: 'Paused' });

  await ctx.restartImpd(undefined, { env: { IMP_RAM_BUDGET_MIB: '256' } });

  const imp = await readImpByName(ctx.db, 'dev');

  expect({
    state: imp?.state,
    hasMemory: (await readSleepFiles(ctx, created.id)) !== null,
  }).toStrictEqual({ state: 'stopped', hasMemory: false });
});

test('it keeps an imp asleep on memory that a refused wake put back', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const memory = createSleepMemory({ ...ctx, disk: ctx.impd.disk });

  const record = await memory.read(created.id);

  invariant(record);

  await withImpTransaction(ctx.db, (trx) => memory.spend(created.id, record.artifact.id, trx));

  usedMemoryFile.write(record.memFile);

  const writeRestore = await memory.prepareRestore(created.id, record.artifact.id);

  await withImpTransaction(ctx.db, writeRestore);

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect({
    state: imp?.state,
    hasMemory: (await readSleepMeta(ctx.db, created.id)) !== null,
  }).toStrictEqual({ state: 'sleeping', hasMemory: true });
});

test('it reconciles a spent snapshot without releasing a different VM grant for the imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  await seedSpentSleepMemory(ctx, created.id);

  await ctx.governor.admit({
    id: created.id,
    vmId: 'v_pending',
    name: 'dev',
    reserveMib: 128,
    memoryMib: 512,
  });

  await ctx.imps.matchImps();

  const [imp, usage] = await Promise.all([readImpByName(ctx.db, 'dev'), ctx.governor.readUsage()]);

  expect(imp).toMatchObject({ state: 'stopped', vmId: null });
  expect(usage).toMatchObject({ usedMib: 0, reservedMib: 128 });
});

test('it keeps a sleeping imp and its memory when a wake that a restart cut before its resume holds them', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const memory = createSleepMemory({ ...ctx, disk: ctx.impd.disk });

  const record = await memory.read(created.id);

  invariant(record);

  await memory.hold(created.id, record);
  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect({
    state: imp?.state,
    isMemoryOnDisk: (await readSleepFiles(ctx, created.id)) !== null,
  }).toStrictEqual({
    state: 'sleeping',
    isMemoryOnDisk: true,
  });
});

// The restart cuts the operation where the VM layer holds it. The held call is let go after the new
// process starts, as a crashed process never finishes it. A cut before a call lands where the
// step's work has not begun, and a cut after it where the work is done and its record is not.
test.each([
  { call: 'createMemoryFiles', moment: 'before' },
  { call: 'createMemoryFiles', moment: 'after' },
  { call: 'pause', moment: 'before' },
  { call: 'pause', moment: 'after' },
  { call: 'writeMemory', moment: 'before' },
  { call: 'writeMemory', moment: 'after' },
  { call: 'stopVm', moment: 'before' },
  { call: 'stopVm', moment: 'after' },
  { call: 'commitMemory', moment: 'before' },
  { call: 'commitMemory', moment: 'after' },
  { call: 'removeJail', moment: 'before' },
  { call: 'removeJail', moment: 'after' },
] as const)(
  'it leaves one process group, no loaded sleep tag and no staging after a restart cut a sleep $moment its $call',
  async (row) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    await createReadyImp(ctx.client, { name: 'dev' });

    const holding = ctx.fake.holdCall(row.call, row.moment);

    ignoreRejection(
      ctx.client.imps.sleep({ name: 'dev' }),
      'the test replaces impd during this call, and reads what the next impd finds',
    );

    await holding.reached;

    const restarting = ctx.restartImpd();

    holding.release();

    await restarting;

    const broken = await readBrokenInvariants(ctx, true);

    expect(broken).toBeEmpty();
  },
);

test.each([
  { call: 'launch', moment: 'before' },
  { call: 'launch', moment: 'after' },
  { call: 'loadMemory', moment: 'before' },
  { call: 'loadMemory', moment: 'after' },
  { call: 'resume', moment: 'before' },
  { call: 'resume', moment: 'after' },
  { call: 'waitForGuest', moment: 'before' },
  { call: 'waitForGuest', moment: 'after' },
] as const)(
  'it leaves one process group, no loaded sleep tag and no staging after a restart cut a wake $moment its $call',
  async (row) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    await createReadyImp(ctx.client, { name: 'dev' });

    await ctx.client.imps.sleep({ name: 'dev' });

    const holding = ctx.fake.holdCall(row.call, row.moment);

    ignoreRejection(
      ctx.client.imps.wake({ name: 'dev' }),
      'the test replaces impd during this call, and reads what the next impd finds',
    );

    await holding.reached;

    const restarting = ctx.restartImpd();

    holding.release();

    await restarting;

    const broken = await readBrokenInvariants(ctx, true);

    expect(broken).toBeEmpty();
  },
);

// Every write that a restart makes for an imp whose guest still runs. The next impd starts from
// what the dead one left.
test.each([
  { moment: 'before-commit', stop: 1 },
  { moment: 'after-commit', stop: 1 },
  { moment: 'before-commit', stop: 2 },
  { moment: 'after-commit', stop: 2 },
  { moment: 'before-commit', stop: 3 },
  { moment: 'after-commit', stop: 3 },
] as const)(
  'it keeps a running guest when impd dies in write $stop $moment of its restart',
  async (row) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    await createReadyImp(ctx.client, { name: 'dev' });

    const before = await readImpByName(ctx.db, 'dev');

    await ctx.restartTwice(row);

    const after = await readImpByName(ctx.db, 'dev');

    expect({
      state: after?.state,
      vmId: after?.vmId,
      broken: await readBrokenInvariants(ctx, true),
    }).toStrictEqual({ state: 'running', vmId: before?.vmId, broken: [] });
  },
);

// Every write that a restart makes for a sleeping imp, with what a cut wake left beside it
test.each([
  { left: 'Running', moment: 'before-commit', stop: 1 },
  { left: 'Running', moment: 'after-commit', stop: 1 },
  { left: 'Running', moment: 'before-commit', stop: 2 },
  { left: 'Running', moment: 'after-commit', stop: 2 },
  { left: 'Running', moment: 'before-commit', stop: 3 },
  { left: 'Running', moment: 'after-commit', stop: 3 },
  { left: 'Running', moment: 'before-commit', stop: 4 },
  { left: 'Running', moment: 'after-commit', stop: 4 },
  { left: 'Running', moment: 'before-commit', stop: 5 },
  { left: 'Running', moment: 'after-commit', stop: 5 },
  { left: 'Running', moment: 'before-commit', stop: 6 },
  { left: 'Running', moment: 'after-commit', stop: 6 },
  { left: 'Running', moment: 'before-commit', stop: 7 },
  { left: 'Running', moment: 'after-commit', stop: 7 },
  { left: 'Paused', moment: 'before-commit', stop: 1 },
  { left: 'Paused', moment: 'after-commit', stop: 1 },
  { left: 'Paused', moment: 'before-commit', stop: 2 },
  { left: 'Paused', moment: 'after-commit', stop: 2 },
  { left: 'Paused', moment: 'before-commit', stop: 3 },
  { left: 'Paused', moment: 'after-commit', stop: 3 },
  { left: 'Paused', moment: 'before-commit', stop: 4 },
  { left: 'Paused', moment: 'after-commit', stop: 4 },
  { left: 'Paused', moment: 'before-commit', stop: 5 },
  { left: 'Paused', moment: 'after-commit', stop: 5 },
  { left: 'Paused', moment: 'before-commit', stop: 6 },
  { left: 'Paused', moment: 'after-commit', stop: 6 },
  { left: 'Paused', moment: 'before-commit', stop: 7 },
  { left: 'Paused', moment: 'after-commit', stop: 7 },
] as const)(
  'it goes on with the $left guest that a cut wake left when impd dies in write $stop $moment of its restart',
  async (row) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    const created = await createReadyImp(ctx.client, { name: 'dev' });

    await ctx.client.imps.sleep({ name: 'dev' });

    const lease = await ctx.imps.guestNetwork.readImpLease(created.id);

    invariant(lease);

    const pid = ctx.fake.spawnOrphan({
      paths: buildTestVmPaths(ctx.dataDir, created.id),
      vmId: 'v_wake',
      attachment: pickGuestNic(lease),
      state: row.left,
    });

    await ctx.restartTwice(row);

    const after = await readImpByName(ctx.db, 'dev');

    expect({
      state: after?.state,
      pid: getStubPid(ctx.fake, after ?? { vmId: null }),
      broken: await readBrokenInvariants(ctx, true),
    }).toStrictEqual({ state: 'running', pid, broken: [] });
  },
);

test.each([
  { moment: 'before-commit', stop: 1 },
  { moment: 'after-commit', stop: 1 },
  { moment: 'before-commit', stop: 2 },
  { moment: 'after-commit', stop: 2 },
  { moment: 'before-commit', stop: 3 },
  { moment: 'after-commit', stop: 3 },
] as const)(
  'it stops the VM of a cut wake that never loaded, and keeps the memory, when impd dies in write $stop $moment of its restart',
  async (row) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    const created = await createReadyImp(ctx.client, { name: 'dev' });

    await ctx.client.imps.sleep({ name: 'dev' });

    ctx.fake.spawnOrphan({
      paths: buildTestVmPaths(ctx.dataDir, created.id),
      state: 'Not started',
    });

    await ctx.restartTwice(row);

    const after = await readImpByName(ctx.db, 'dev');

    expect({
      state: after?.state,
      vms: ctx.fake.alive.size,
      broken: await readBrokenInvariants(ctx, true),
    }).toStrictEqual({ state: 'sleeping', vms: 0, broken: [] });
  },
);

test.each([
  { moment: 'before-commit', stop: 1 },
  { moment: 'after-commit', stop: 1 },
  { moment: 'before-commit', stop: 2 },
  { moment: 'after-commit', stop: 2 },
  { moment: 'before-commit', stop: 3 },
  { moment: 'after-commit', stop: 3 },
] as const)(
  'it leaves an imp whose guest ran from its memory and died to boot cold when impd dies in write $stop $moment of its restart',
  async (row) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    const created = await createReadyImp(ctx.client, { name: 'dev' });

    await ctx.client.imps.sleep({ name: 'dev' });

    await seedSpentSleepMemory(ctx, created.id);

    await ctx.restartTwice(row);

    const after = await readImpByName(ctx.db, 'dev');

    expect({
      state: after?.state,
      isMemoryOnDisk: (await readSleepFiles(ctx, created.id)) !== null,
      broken: await readBrokenInvariants(ctx, true),
    }).toStrictEqual({ state: 'stopped', isMemoryOnDisk: false, broken: [] });
  },
);

// A restored database can put the imp back to sleep on memory that its running guest came from.
test.each([
  { moment: 'before-commit', stop: 1 },
  { moment: 'after-commit', stop: 1 },
  { moment: 'before-commit', stop: 2 },
  { moment: 'after-commit', stop: 2 },
  { moment: 'before-commit', stop: 3 },
  { moment: 'after-commit', stop: 3 },
  { moment: 'before-commit', stop: 4 },
  { moment: 'after-commit', stop: 4 },
  { moment: 'before-commit', stop: 5 },
  { moment: 'after-commit', stop: 5 },
] as const)(
  'it goes on with the guest of an imp that sleeps on used memory when impd dies in write $stop $moment of its restart',
  async (row) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    const created = await createReadyImp(ctx.client, { name: 'dev' });

    await ctx.client.imps.sleep({ name: 'dev' });

    const files = await readSleepFiles(ctx, created.id);

    invariant(files);

    usedMemoryFile.write(files.memFile);

    const pid = ctx.fake.spawnOrphan({
      paths: buildTestVmPaths(ctx.dataDir, created.id),
      vmId: 'v_wake',
    });

    await ctx.restartTwice(row);

    const after = await readImpByName(ctx.db, 'dev');

    expect({
      state: after?.state,
      pid: getStubPid(ctx.fake, after ?? { vmId: null }),
      hasMemory: (await readSleepFiles(ctx, created.id)) !== null,
    }).toStrictEqual({ state: 'running', pid, hasMemory: false });
  },
);

test.each([
  { moment: 'before-commit', stop: 1 },
  { moment: 'after-commit', stop: 1 },
  { moment: 'before-commit', stop: 2 },
  { moment: 'after-commit', stop: 2 },
  { moment: 'before-commit', stop: 3 },
  { moment: 'after-commit', stop: 3 },
] as const)(
  'it dates the disk of a stopped imp that an unnamed VM may have written when impd dies in write $stop $moment of its restart',
  async (row) => {
    const ctx = await setupTest({ frozenClockMs: Date.UTC(2026, 4, 8) });

    await ctx.createTestImage('ubuntu');

    const created = await createReadyImp(ctx.client, { name: 'dev' });

    await ctx.client.imps.stop({ name: 'dev' });

    ctx.fake.spawnOrphan({
      paths: buildTestVmPaths(ctx.dataDir, created.id),
      vmId: 'v_orphan',
    });

    ctx.advance(500);

    await ctx.restartTwice(row);

    const after = await readImpByName(ctx.db, 'dev');

    expect({
      state: after?.state,
      diskChangedAtMs: after?.diskChangedAtMs,
      vms: ctx.fake.alive.size,
    }).toStrictEqual({ state: 'stopped', diskChangedAtMs: ctx.now(), vms: 0 });
  },
);

test('it leaves one process group, no loaded sleep tag and no staging after a restart that follows a finished sleep', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.restartImpd();

  const broken = await readBrokenInvariants(ctx, true);

  expect(broken).toBeEmpty();
});

test('it leaves one process group, no loaded sleep tag and no staging after a restart that follows a finished wake', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });
  await ctx.restartImpd();

  const broken = await readBrokenInvariants(ctx, true);

  expect(broken).toBeEmpty();
});

test('it commits the sleep of an imp whose restart cut it after its staged files became the artifact', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);
  const holding = ctx.fake.holdCall('commitMemory', 'after');

  ignoreRejection(
    ctx.client.imps.sleep({ name: 'dev' }),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await holding.reached;

  const stage = readdirSync(paths.snapshotDir).find((name) => name.startsWith('new-'));

  invariant(typeof stage === 'string');

  // the cut fell between the move and the row
  await ctx.storage.renameArtifact(
    buildSleepStageKey(created.id, stage.slice('new-'.length)),
    `sl-${stage.slice('new-'.length)}`,
  );

  const restarting = ctx.restartImpd();

  holding.release();

  await restarting;

  const imp = await readImpByName(ctx.db, 'dev');
  const broken = await readBrokenInvariants(ctx, true);

  expect({ state: imp?.state, broken }).toStrictEqual({ state: 'sleeping', broken: [] });
});

// In each of these a pool of 2 MiB pages takes the whole budget and leaves nothing outside it, so a
// pool imp's VM resumes only when admission is told its pages.
test('it adopts the VM a cut wake left of a pool imp with no RAM left outside the pool', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');
  updateEnv('IMP_RAM_BUDGET_MIB', '4096');

  const pool = { totalMib: 4096, freeMib: 4096 };

  const ctx = await setupTest({ env: readImpEnv(), readHugePagePool: () => ({ ...pool }) });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, {
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 512,
  });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'dev' });

  ctx.fake.spawnOrphan({ paths, state: 'Paused' });

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp?.state).toBe('running');
});

test('it leaves a pool imp asleep with its memory when the pool cannot hold the VM a cut wake left', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');
  updateEnv('IMP_RAM_BUDGET_MIB', '4096');

  const pool = { totalMib: 4096, freeMib: 4096 };

  const ctx = await setupTest({ env: readImpEnv(), readHugePagePool: () => ({ ...pool }) });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, {
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 512,
  });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'dev' });

  ctx.fake.spawnOrphan({ paths, state: 'Paused' });

  pool.freeMib = 384;

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect({
    state: imp?.state,
    hasMemory: (await readSleepMeta(ctx.db, created.id)) !== null,
  }).toStrictEqual({ state: 'sleeping', hasMemory: true });
});

test('it resumes a pool imp that an older impd’s cut sleep left paused, with no RAM left outside the pool', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');
  updateEnv('IMP_RAM_BUDGET_MIB', '4096');

  const pool = { totalMib: 4096, freeMib: 4096 };

  const ctx = await setupTest({ env: readImpEnv(), readHugePagePool: () => ({ ...pool }) });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256, maxMemoryMib: 512 });

  const sleeping = ctx.fake.hold('sleep');

  ignoreRejection(
    ctx.client.imps.sleep({ name: 'dev' }),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await sleeping.reached;

  const running = await readImpByName(ctx.db, 'dev');

  invariant(running);

  // an older impd's sleep left no operation
  await seedNoOperations(ctx.db);

  await ctx.restartImpd();

  expect(ctx.fake.readState(getStubPid(ctx.fake, running))).toBe('Running');
});

test.each([
  { freeMib: 4096, expected: 'Running', refusals: 0 },
  { freeMib: 384, expected: 'Paused', refusals: 2 },
])(
  'it rolls back a cut sleep of a pool imp to a $expected VM with $freeMib MiB of the pool free',
  async (row) => {
    updateEnv('IMP_HUGE_PAGES', '2M');
    updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');
    updateEnv('IMP_RAM_BUDGET_MIB', '4096');

    const pool = { totalMib: 4096, freeMib: 4096 };

    const ctx = await setupTest({ env: readImpEnv(), readHugePagePool: () => ({ ...pool }) });

    await ctx.createTestImage('ubuntu');

    await createReadyImp(ctx.client, { name: 'dev', memoryMib: 256, maxMemoryMib: 512 });

    const sleeping = ctx.fake.hold('sleep');

    ignoreRejection(
      ctx.client.imps.sleep({ name: 'dev' }),
      'the test replaces impd during this call, and reads what the next impd finds',
    );

    await sleeping.reached;

    const running = await readImpByName(ctx.db, 'dev');

    invariant(running);

    pool.freeMib = row.freeMib;

    const lines = captureImpdLogs();

    await ctx.restartImpd();

    expect(ctx.fake.readState(getStubPid(ctx.fake, running))).toBe(row.expected);

    const refusals = lines.filter((line) => line.includes('could not admit its paused VM'));

    expect(refusals).toHaveLength(row.refusals);
  },
);

test('it keeps the guest of a pool imp that a cut wake left running, however short the pool is', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');
  updateEnv('IMP_ELASTIC_POOL_PAGES', 'on');
  updateEnv('IMP_RAM_BUDGET_MIB', '4096');

  const pool = { totalMib: 4096, freeMib: 4096 };

  const ctx = await setupTest({ env: readImpEnv(), readHugePagePool: () => ({ ...pool }) });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, {
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 512,
  });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'dev' });

  ctx.fake.spawnOrphan({ paths });

  pool.freeMib = 384;

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp?.state).toBe('running');
});

test.each([
  { phase: 'Paused', state: 'sleeping', hasMemory: true },
  { phase: 'Running', state: 'running', hasMemory: false },
] as const)(
  'it keeps the processes of an imp whose cut wake left a $phase VM that the RAM budget refuses',
  async (row) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    const created = await createReadyImp(ctx.client, { name: 'dev', memoryMib: 512 });

    const paths = buildTestVmPaths(ctx.dataDir, created.id);

    await ctx.client.imps.sleep({ name: 'dev' });

    ctx.fake.spawnOrphan({ paths, state: row.phase });

    await ctx.restartImpd(undefined, { env: { IMP_RAM_BUDGET_MIB: '256' } });

    const imp = await readImpByName(ctx.db, 'dev');

    expect({
      state: imp?.state,
      hasMemory: (await readSleepMeta(ctx.db, created.id)) !== null,
      resumes: ctx.fake.adoptedResumes,
    }).toStrictEqual({ state: row.state, hasMemory: row.hasMemory, resumes: [] });
  },
);

test('it leaves an imp asleep with its memory when admission refuses a paused VM whose adoption a restart cut', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev', memoryMib: 512 });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'dev' });

  // the adoption took the memory off its tag, and impd stopped before the guest ran
  await seedSpentSleepMemory(ctx, created.id);

  ctx.fake.spawnOrphan({ paths, state: 'Paused' });

  await ctx.restartImpd(undefined, { env: { IMP_RAM_BUDGET_MIB: '256' } });

  const imp = await readImpByName(ctx.db, 'dev');

  expect({
    state: imp?.state,
    hasMemory: (await readSleepMeta(ctx.db, created.id)) !== null,
    resumes: ctx.fake.adoptedResumes,
  }).toStrictEqual({ state: 'sleeping', hasMemory: true, resumes: [] });
});

test('it charges the paused VM of a pool imp for its pool pages after IMP_HUGE_PAGES is turned off', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');

  const pool = { totalMib: 1024, freeMib: 1024 };

  const ctx = await setupTest({ env: readImpEnv(), readHugePagePool: () => ({ ...pool }) });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev', memoryMib: 512 });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);

  await ctx.client.imps.sleep({ name: 'dev' });

  ctx.fake.spawnOrphan({ paths, state: 'Paused' });

  pool.freeMib = 256;

  await ctx.restartImpd(undefined, { env: { IMP_HUGE_PAGES: 'off' } });

  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp?.state).toBe('sleeping');
});

test('it counts the first interval after restoring a host tap on adoption', async () => {
  const stub = buildStubCpuCgroups();
  const traffic = { rxBytes: 1200, txBytes: 800 };

  const ctx = await setupTest({
    cgroups: stub.cgroups,
    frozenClockMs: 1_000_000,
    boundaries: { imps: { readNetBytes: () => ({ ...traffic }) } },
  });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'oak' });

  await ctx.restartImpd();

  ctx.advance(5000);

  traffic.rxBytes += 123;
  traffic.txBytes += 45;

  stub.cpuStats.set(created.id, { usageUsec: 2_500_000, throttledUsec: 0 });

  await ctx.imps.sampleResources();

  const imp = await ctx.client.imps.get({ name: 'oak' });

  const sample = imp.resources?.sample;

  expect([sample?.cpuPercent, sample?.netRxBytes, sample?.netTxBytes]).toStrictEqual([50, 123, 45]);
});

test('it still adopts a second VM when restoring one memory limit fails', async () => {
  const state = { fail: false };

  const ctx = await setupTest({
    boundaries: {
      host: {
        memoryLimit: {
          setGuestMib: () => {
            if (state.fail) {
              throw new Error('controller declined the limit');
            }
          },
        },
      },
    },
  });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'birch', memoryMib: 256, maxMemoryMib: 512 });
  await createReadyImp(ctx.client, { name: 'pine' });

  state.fail = true;

  await ctx.restartImpd();

  const birch = await readImpByName(ctx.db, 'birch');
  const pine = await readImpByName(ctx.db, 'pine');

  expect([birch?.state, pine?.state]).toStrictEqual(['running', 'running']);
});

test('it resumes a cut sleep on an exclusive socket when the state API times out through adoption', async () => {
  const ctx = await setupTest({ frozenClockMs: 1_800_000_000_000 });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const sleeping = ctx.fake.hold('sleep');

  ignoreRejection(ctx.client.imps.sleep({ name: 'dev' }), 'the next impd recovers the sleep');

  await sleeping.reached;

  const running = await readImpByName(ctx.db, 'dev');

  invariant(typeof running?.vmId === 'string');

  ctx.fake.queue('vmState', ...Array.from({ length: 150 }, () => 'fail' as const));

  await ctx.restartImpd();

  const state = ctx.fake.readState(getStubPid(ctx.fake, running));

  expect(state).toBe('Running');
});

test('it records a disk change when startup stops a boot VM before the row saw it', async () => {
  const ctx = await setupTest({ frozenClockMs: Date.UTC(2026, 4, 8) });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'grove' });

  await ctx.client.imps.stop({ name: 'grove' });

  const orphan = ctx.fake.spawnOrphan({
    paths: buildTestVmPaths(ctx.dataDir, imp.id),
    vmId: 'v_orphan',
  });

  ctx.advance(500);

  await ctx.imps.matchImps();

  const row = await readImpByName(ctx.db, 'grove');

  expect(ctx.fake.alive.has(orphan)).toBeFalse();
  expect(row).toMatchObject({ state: 'stopped', vmId: null, diskChangedAtMs: ctx.now() });
});

test('it records a failed cold boot that ended without a kernel fault', async () => {
  const ctx = await setupTest({ frozenClockMs: Date.UTC(2026, 4, 8) });

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'grove' });

  await ctx.client.imps.stop({ name: 'grove' });

  const before = ctx.fake.boots.length;

  ctx.advance(400);
  ctx.fake.queue('guestResume', 'fail');

  await expect(ctx.client.imps.start({ name: 'grove' })).rejects.toThrow();

  const row = await readImpByName(ctx.db, 'grove');

  expect(ctx.fake.boots.length).toBeGreaterThan(before);

  expect(row).toMatchObject({
    state: 'error',
    vmId: null,
    diskChangedAtMs: ctx.now(),
    hasOopsHold: false,
  });
});
