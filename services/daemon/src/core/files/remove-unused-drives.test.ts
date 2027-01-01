import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Imp } from '@impz/api';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { STUB_AGENT_VERSION } from '@impz/testing/stand-in/vm/build-stub-vmm';
import { updateEnv } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { buildMockNewImp } from '../../test-utils/core/build-mock-new-imp';
import { getStubPid } from '../../test-utils/core/get-stub-pid';
import { readBrokenInvariants } from '../../test-utils/core/read-broken-invariants';
import { waitForOutcome } from '../../test-utils/core/wait-for-outcome';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { createImp } from '../../test-utils/platform/create-imp';
import { seedAwakeUntil } from '../../test-utils/platform/seed-awake-until';
import { seedOperation } from '../../test-utils/platform/seed-operation';
import { buildMockHostIdentity } from '../../test-utils/vm/build-mock-host-identity';
import { buildMockWakeParams } from '../../test-utils/vm/build-mock-wake-params';
import { buildStubCpuCgroups } from '../../test-utils/vm/build-stub-cpu-cgroups';
import { createTestArtifacts } from '../../test-utils/vm/create-test-artifacts';
import { readSleepFiles } from '../../test-utils/vm/read-sleep-files';
import { readSleepMeta } from '../../test-utils/vm/read-sleep-meta';
import { seedSleepMemory } from '../../test-utils/vm/seed-sleep-memory';
import { seedSleepMeta } from '../../test-utils/vm/seed-sleep-meta';
import { readVmIdentity } from '../../vm/sleep/vm-identity';
import { buildImpPaths, buildSystemDrivePath } from '../../vm/storage/build-imp-paths';
import { WAKE_KIND } from '../life/load/wake-params';
import { readImpByName } from '../rows/list-imps';
import { writeArtifactHold } from './artifacts/write-artifact-hold';
import { buildSleepTag } from './build-sleep-tag';
import { removeUnusedDrives } from './remove-unused-drives';

async function setupTest(options: Pick<TestImpdOptions, 'cgroups'> = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, { ...options, env: readImpEnv() });

  return Object.assign(harness, {
    oldDrive: harness.readIdentity().systemDrive,
  });
}

test('it keeps every imp through an agent upgrade, and asleep on the kept drive', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  for (const name of ['awake', 'held', 'asleep', 'off']) {
    await createReadyImp(ctx.client, { name });
  }

  const heldHeld = await ctx.client.imps.get({ name: 'held' });

  await seedAwakeUntil(ctx.impd.tableCore, heldHeld.id, ctx.now() + 3_600_000);

  await ctx.client.imps.sleep({ name: 'asleep' });
  await ctx.client.imps.stop({ name: 'off' });

  ctx.fake.queue('boot', 'fail');

  const breaking = createReadyImp(ctx.client, { name: 'broken' });

  const broken = await waitForOutcome(breaking, 10_000);
  const image = await ctx.images.readImage('ubuntu');

  invariant(image, 'The test made the image.');

  await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'creating',
      imageName: image.name,
      imageArtifactId: image.id,
      slot: 9,
      ip: '10.66.0.38',
    }),
  );

  const oldDrive = ctx.readIdentity().systemDrivePath;

  await ctx.imps.sleepAllImps();
  await ctx.restartImpd(ctx.createSystemDrive('d2'.repeat(32)));

  const pruned = ctx.logs.filter((line) =>
    line.startsWith('INFO impd.storage removed system drive'),
  );

  const imps = await ctx.client.imps.list();

  const listed = new Map(imps.map((imp) => [imp.name, imp]));

  expect(broken).toBe('failed');

  await expect(breaking).rejects.toMatchObject({
    code: 'CREATE_FAILED',
    message: 'boot failed: no agent',
  });

  expect(pruned).toBeEmpty();
  expect(existsSync(oldDrive)).toBeTrue();
  expect(listed.get('awake')).toMatchObject({ state: 'sleeping', outdated: ['agent'] });
  expect(listed.get('held')).toMatchObject({ state: 'sleeping', outdated: ['agent'] });
  expect(listed.get('asleep')).toMatchObject({ state: 'sleeping', outdated: ['agent'] });
  expect(listed.get('off')?.state).toBe('stopped');
  expect(listed.get('broken')?.state).toBe('error');
  expect(listed.get('creating')?.state).toBe('error');
  expect(imps).toSatisfyAll((imp: Readonly<Imp>) => imp.coldBootReason === undefined);
});

test('it wakes a kept imp on the old agent after an agent upgrade', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const awake = await createReadyImp(ctx.client, { name: 'awake' });
  const asleep = await createReadyImp(ctx.client, { name: 'asleep' });

  writeFileSync(buildImpPaths(ctx.dataDir, awake.id).disk, 'disk of awake');
  writeFileSync(buildImpPaths(ctx.dataDir, asleep.id).disk, 'disk of asleep');

  await ctx.client.imps.sleep({ name: 'asleep' });
  await ctx.imps.sleepAllImps();
  await ctx.restartImpd(ctx.createSystemDrive('d2'.repeat(32)));

  const wakesBefore = ctx.fake.wakes.length;

  const woken = await ctx.client.imps.wake({ name: 'asleep' });

  const wokenDrive = readVmIdentity(buildImpPaths(ctx.dataDir, asleep.id))?.systemDrive;

  const invariants = await readBrokenInvariants(ctx, true);

  expect(ctx.fake.wakes).toHaveLength(wakesBefore + 1);
  expect(woken).toMatchObject({ state: 'running', outdated: ['agent'] });
  expect(wokenDrive).toBe(ctx.oldDrive);
  expect(readFileSync(buildImpPaths(ctx.dataDir, asleep.id).disk, 'utf8')).toBe('disk of asleep');
  expect(readFileSync(buildImpPaths(ctx.dataDir, awake.id).disk, 'utf8')).toBe('disk of awake');
  expect(invariants).toBeEmpty();
});

test('it starts a stopped imp on the new agent after an agent upgrade', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const off = await createReadyImp(ctx.client, { name: 'off' });

  writeFileSync(buildImpPaths(ctx.dataDir, off.id).disk, 'disk of off');

  await ctx.client.imps.stop({ name: 'off' });
  await ctx.imps.sleepAllImps();
  await ctx.restartImpd(ctx.createSystemDrive('d2'.repeat(32)));

  const started = await ctx.client.imps.start({ name: 'off' });

  const startedDrive = readVmIdentity(buildImpPaths(ctx.dataDir, off.id))?.systemDrive;

  const invariants = await readBrokenInvariants(ctx, true);

  expect(started.state).toBe('running');
  expect(started.outdated).toBeUndefined();
  expect(startedDrive).toBe('d2'.repeat(32));
  expect(readFileSync(buildImpPaths(ctx.dataDir, off.id).disk, 'utf8')).toBe('disk of off');
  expect(invariants).toBeEmpty();
});

test('it says why a sleeping imp whose drive is gone boots cold', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.imps.sleepAllImps();
  await ctx.restartImpd(ctx.createSystemDrive('d2'.repeat(32)));

  rmSync(buildSystemDrivePath(ctx.dataDir, ctx.oldDrive));

  const asleep = await ctx.client.imps.get({ name: 'dev' });

  expect(asleep).toMatchObject({
    state: 'sleeping',
    nextBootReason: `its agent drive ${ctx.oldDrive.slice(0, 12)} is gone`,
  });
});

test('it boots cold a sleeping imp whose drive is gone, and keeps its disk', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const paths = buildImpPaths(ctx.dataDir, created.id);

  writeFileSync(paths.disk, 'disk of dev');

  await ctx.imps.sleepAllImps();
  await ctx.restartImpd(ctx.createSystemDrive('d2'.repeat(32)));

  rmSync(buildSystemDrivePath(ctx.dataDir, ctx.oldDrive));

  const wakesBefore = ctx.fake.wakes.length;

  const woken = await ctx.client.imps.wake({ name: 'dev' });

  expect(ctx.fake.wakes).toHaveLength(wakesBefore);
  expect(woken.state).toBe('running');
  expect(woken.coldBootReason).toBe(`its agent drive ${ctx.oldDrive.slice(0, 12)} is gone`);
  expect(woken.outdated).toBeUndefined();
  expect(readFileSync(paths.disk, 'utf8')).toBe('disk of dev');
});

test('it wakes a jailed imp with its memory on the old drive after an agent upgrade', async () => {
  updateEnv('IMP_JAILER', 'true');

  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups({ isMemoryEnforced: true }).cgroups,
  });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.restartImpd(ctx.createSystemDrive('d2'.repeat(32)));

  const woken = await ctx.client.imps.wake({ name: 'dev' });

  const wokenDrive = readVmIdentity(buildImpPaths(ctx.dataDir, created.id))?.systemDrive;

  expect(woken.coldBootReason).toBeUndefined();
  expect(ctx.fake.wakes).toHaveLength(1);
  expect(wokenDrive).toBe(ctx.oldDrive);
});

test('it marks a VM re-adopted after a drive change as on the old agent', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.restartImpd(ctx.createSystemDrive('d2'.repeat(32)));

  const pruned = ctx.logs.filter((line) =>
    line.startsWith('INFO impd.storage removed system drive'),
  );

  const awake = await ctx.client.imps.get({ name: 'dev' });

  expect(pruned).toBeEmpty();
  expect(awake.outdated).toStrictEqual(['agent']);
});

test('it records in the snapshot the drive a re-adopted VM booted from', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const oldDrivePath = ctx.readIdentity().systemDrivePath;

  await ctx.restartImpd(ctx.createSystemDrive('d2'.repeat(32)));
  await ctx.client.imps.sleep({ name: 'dev' });

  const sleptMeta = await readSleepMeta(ctx.db, created.id);

  expect(sleptMeta).toMatchObject({
    systemDrive: ctx.oldDrive,
    systemDrivePath: oldDrivePath,
  });
});

test('it wakes a re-adopted VM from the old drive its snapshot names', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.restartImpd(ctx.createSystemDrive('d2'.repeat(32)));

  const upgraded = ctx.client;

  await upgraded.imps.sleep({ name: 'dev' });

  const woken = await upgraded.imps.wake({ name: 'dev' });

  expect(woken.coldBootReason).toBeUndefined();
  expect(ctx.fake.wakes).toHaveLength(1);
});

test('it keeps the newer drive on a downgrade while a snapshot names it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.imps.sleepAllImps();
  await ctx.restartImpd(ctx.createSystemDrive('d2'.repeat(32)));
  await ctx.client.imps.stop({ name: 'dev' });
  await ctx.client.imps.start({ name: 'dev' });
  await ctx.imps.sleepAllImps();
  await ctx.restartImpd(ctx.createSystemDrive(ctx.oldDrive));

  const pruned = ctx.logs.filter((line) =>
    line.startsWith('INFO impd.storage removed system drive'),
  );

  expect(pruned).toBeEmpty();
});

test('it wakes on a downgrade the snapshot the newer drive wrote', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.imps.sleepAllImps();
  await ctx.restartImpd(ctx.createSystemDrive('d2'.repeat(32)));
  await ctx.client.imps.stop({ name: 'dev' });
  await ctx.client.imps.start({ name: 'dev' });
  await ctx.imps.sleepAllImps();
  await ctx.restartImpd(ctx.createSystemDrive(ctx.oldDrive));

  const woken = await ctx.client.imps.wake({ name: 'dev' });

  const wokenDrive = readVmIdentity(buildImpPaths(ctx.dataDir, created.id))?.systemDrive;

  expect(woken).toMatchObject({ state: 'running', outdated: ['agent'] });
  expect(wokenDrive).toBe('d2'.repeat(32));
});

test('it prunes the newer drive once nothing names it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.imps.sleepAllImps();
  await ctx.restartImpd(ctx.createSystemDrive('d2'.repeat(32)));
  await ctx.client.imps.stop({ name: 'dev' });
  await ctx.client.imps.start({ name: 'dev' });
  await ctx.imps.sleepAllImps();
  await ctx.restartImpd(ctx.createSystemDrive(ctx.oldDrive));
  await ctx.client.imps.wake({ name: 'dev' });
  await ctx.client.imps.stop({ name: 'dev' });
  await ctx.restartImpd(ctx.createSystemDrive(ctx.oldDrive));

  const pruned = ctx.logs.filter((line) =>
    line.startsWith('INFO impd.storage removed system drive'),
  );

  expect(pruned).toStrictEqual([
    `INFO impd.storage removed system drive ${'d2'.repeat(32)}.squashfs: no imp uses it`,
  ]);
});

test('it says a snapshot from an older impd boots cold', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const paths = buildImpPaths(ctx.dataDir, created.id);

  const meta = await readSleepMeta(ctx.db, paths.impId);

  invariant(meta);

  const { systemDrivePath: _path, agentVersion: _agent, ...legacy } = meta;

  await seedSleepMeta(ctx.db, paths.impId, { ...legacy, systemDrive: '9f3c51a07e2b44d1' });

  await ctx.restartImpd(ctx.createSystemDrive('d2'.repeat(32)));

  const asleep = await ctx.client.imps.get({ name: 'dev' });

  expect(asleep).toMatchObject({
    state: 'sleeping',
    nextBootReason: 'the snapshot is from an older impd',
  });
});

test('it boots cold once a snapshot from an older impd, and keeps the disk', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const paths = buildImpPaths(ctx.dataDir, created.id);

  writeFileSync(paths.disk, 'disk of dev');

  await ctx.client.imps.sleep({ name: 'dev' });

  const meta = await readSleepMeta(ctx.db, paths.impId);

  invariant(meta);

  const { systemDrivePath: _path, agentVersion: _agent, ...legacy } = meta;

  await seedSleepMeta(ctx.db, paths.impId, { ...legacy, systemDrive: '9f3c51a07e2b44d1' });

  await ctx.restartImpd(ctx.createSystemDrive('d2'.repeat(32)));

  const lines = captureImpdLogs();

  const woken = await ctx.client.imps.wake({ name: 'dev' });

  expect(woken.state).toBe('running');
  expect(ctx.fake.wakes).toBeEmpty();
  expect(readFileSync(paths.disk, 'utf8')).toBe('disk of dev');

  expect(lines).toContain(
    'INFO impd.imps imp=dev cold boot instead of a wake: the snapshot is from an older impd',
  );
});

test.each([
  { stops: [], scenario: 'on the first stop' },
  { stops: ['fail'], scenario: 'after one failed stop' },
] as const)('it boots cold when the wrong agent stops $scenario', async (row) => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const paths = buildImpPaths(ctx.dataDir, created.id);

  const meta = await readSleepMeta(ctx.db, paths.impId);

  invariant(meta);

  await seedSleepMeta(ctx.db, paths.impId, { ...meta, agentVersion: '0.0.9' });

  ctx.fake.queue('stop', ...row.stops);

  const woken = await ctx.client.imps.wake({ name: 'dev' });

  expect(woken).toMatchObject({
    state: 'running',
    coldBootReason: `the agent answered as ${STUB_AGENT_VERSION}, not 0.0.9`,
  });

  expect(ctx.fake.wakes).toHaveLength(1);
  expect(ctx.fake.alive.size).toBe(1);
});

test('it keeps the disk to a woken VM with the wrong agent that will not stop', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const paths = buildImpPaths(ctx.dataDir, created.id);

  const meta = await readSleepMeta(ctx.db, paths.impId);

  invariant(meta);

  await seedSleepMeta(ctx.db, paths.impId, { ...meta, agentVersion: '0.0.9' });

  ctx.fake.queue('stop', 'fail', 'fail', 'fail');

  const lines = captureImpdLogs();
  const waking = ctx.client.imps.wake({ name: 'dev' });

  const outcome = await waitForOutcome(waking, 10_000);
  const imp = await readImpByName(ctx.db, 'dev');
  const invariants = await readBrokenInvariants(ctx, true);
  const logID = await ctx.db.log.readLogID();
  const events = await ctx.client.events.list({ after: 0, logID, limit: 1000 });

  expect(outcome).toBe('failed');

  const survivedPid = String(ctx.fake.wakes[0]);

  const undoWarning = new RegExp(
    `WARNING impd.events imp=dev operation .+ of kind vm.wake on ${created.id} at waitForGuest parked: launch: firecracker ${survivedPid} survived SIGKILL`,
    'u',
  );

  expect(lines.filter((line) => !line.startsWith('INFO impd.artifact'))).toStrictEqual([
    expect.stringMatching(undoWarning),
    `WARNING impd.imps imp=dev could not stop the woken VM: firecracker ${survivedPid} survived SIGKILL`,
  ]);

  await expect(waking).rejects.toMatchObject({
    code: 'PARKED',
    message: expect.stringContaining(`launch: firecracker ${survivedPid} survived SIGKILL`),
  });

  expect(ctx.fake.alive.size).toBe(1);
  expect(ctx.fake.wakes).toHaveLength(1);
  expect(imp).toMatchObject({ state: 'error' });
  expect([getStubPid(ctx.fake, imp ?? { vmId: null })]).toStrictEqual(ctx.fake.wakes);
  expect(invariants).toBeEmpty();

  expect(
    events.events.flatMap((event) =>
      event.ev === 'ImpChanged' && event.reason === 'failed' ? [event.detail?.fallback] : [],
    ),
  ).toStrictEqual([undefined]);
});

test('it runs a boot whose vm.json cannot be written, and logs why', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.stop({ name: 'dev' });

  const paths = buildImpPaths(ctx.dataDir, created.id);

  rmSync(paths.vmIdentity);
  mkdirSync(`${paths.vmIdentity}/blocked`, { recursive: true });

  const lines = captureImpdLogs();

  const started = await ctx.client.imps.start({ name: 'dev' });

  expect(started.state).toBe('running');

  expect(lines).toContain(
    `WARNING impd.imps imp=dev could not write vm.json: EISDIR: illegal operation on a directory, rename '${paths.vmIdentity}.new' -> '${paths.vmIdentity}'`,
  );
});

test('it marks a VM booted by an impd that kept no identity as from an older impd', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  rmSync(buildImpPaths(ctx.dataDir, created.id).vmIdentity);

  await ctx.restartImpd(ctx.createSystemDrive('d2'.repeat(32)));

  const awake = await ctx.client.imps.get({ name: 'dev' });

  expect(awake.outdated).toStrictEqual(['impd']);
});

test('it says the next wake of a VM booted by an impd that kept no identity boots cold', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  rmSync(buildImpPaths(ctx.dataDir, created.id).vmIdentity);

  await ctx.restartImpd(ctx.createSystemDrive('d2'.repeat(32)));

  const upgraded = ctx.client;

  await upgraded.imps.sleep({ name: 'dev' });

  const asleep = await upgraded.imps.get({ name: 'dev' });

  expect(asleep.nextBootReason).toBe('the snapshot is from an older impd');
});

test('it clears on a sleep the reason the last boot was cold', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.imps.sleepAllImps();
  await ctx.restartImpd(ctx.createSystemDrive('d2'.repeat(32)));

  rmSync(buildSystemDrivePath(ctx.dataDir, ctx.oldDrive));

  const upgraded = ctx.client;

  await upgraded.imps.wake({ name: 'dev' });
  await upgraded.imps.sleep({ name: 'dev' });

  const woken = await upgraded.imps.wake({ name: 'dev' });

  expect(woken.coldBootReason).toBeUndefined();
  expect(ctx.fake.wakes).toHaveLength(1);
});

test('it never removes a drive in use when the data dir moved, by its file name', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const paths = buildImpPaths(ctx.dataDir, created.id);

  const meta = await readSleepMeta(ctx.db, paths.impId);

  invariant(meta);

  await seedSleepMeta(ctx.db, paths.impId, {
    ...meta,
    systemDrivePath: `/old/imp/system/drives/${ctx.oldDrive}.squashfs`,
  });

  await ctx.restartImpd(ctx.createSystemDrive('d2'.repeat(32)));

  const pruned = ctx.logs.filter((line) =>
    line.startsWith('INFO impd.storage removed system drive'),
  );

  expect(pruned).toBeEmpty();
  expect(existsSync(buildSystemDrivePath(ctx.dataDir, ctx.oldDrive))).toBeTrue();
});

test('it counts in system.info the imps an agent upgrade left outdated or without a snapshot', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'kept' });

  const lost = await createReadyImp(ctx.client, { name: 'lost' });

  await createReadyImp(ctx.client, { name: 'off' });

  await ctx.client.imps.stop({ name: 'off' });
  await ctx.imps.sleepAllImps();
  await ctx.restartImpd(ctx.createSystemDrive('d2'.repeat(32)));

  const lostMemory = await readSleepFiles(ctx, lost.id);

  invariant(lostMemory);
  rmSync(lostMemory.memFile);

  const info = await ctx.client.system.info();

  expect(info.bootStatus).toStrictEqual({
    coldBoots: 1,
    outdated: { firecracker: 0, kernel: 0, agent: 1 },
  });
});

test('it boots cold a sleeping imp whose snapshot is gone after an agent upgrade', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const lost = await createReadyImp(ctx.client, { name: 'lost' });

  await ctx.imps.sleepAllImps();
  await ctx.restartImpd(ctx.createSystemDrive('d2'.repeat(32)));

  const lostMemory = await readSleepFiles(ctx, lost.id);

  invariant(lostMemory);
  rmSync(lostMemory.memFile);

  const wakesBefore = ctx.fake.wakes.length;

  const woken = await ctx.client.imps.wake({ name: 'lost' });

  expect(woken.state).toBe('running');
  expect(ctx.fake.wakes).toHaveLength(wakesBefore);
});

test('it counts in system.info a running imp on an older firecracker as a cold boot to come', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.restartImpd({ ...ctx.readIdentity(), firecrackerVersion: 'v1.18.0' });

  const info = await ctx.client.system.info();

  expect(info.bootStatus).toStrictEqual({
    coldBoots: 1,
    outdated: { firecracker: 1, kernel: 0, agent: 0 },
  });
});

test('it says a running imp on an older firecracker boots cold after its sleep', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.restartImpd({ ...ctx.readIdentity(), firecrackerVersion: 'v1.18.0' });

  const client = ctx.client;

  await client.imps.sleep({ name: 'dev' });

  const asleep = await client.imps.get({ name: 'dev' });

  expect(asleep.nextBootReason).toBe('firecrackerVersion changed (v1.17.0 → v1.18.0)');
});

test('it keeps the drive that an open wake restores from, though no snapshot names it', async () => {
  const ctx = await setupTest();

  const drive = 'd3'.repeat(32);

  ctx.createSystemDrive(drive);

  await seedOperation(ctx.db, {
    kind: WAKE_KIND,
    params: buildMockWakeParams({ readOnlyFiles: [buildSystemDrivePath(ctx.dataDir, drive)] }),
    targetId: 'imp-1',
    state: 'queued',
    nowMs: ctx.now(),
  });

  const removed = await removeUnusedDrives(ctx.db, {
    dataDir: ctx.dataDir,
    findPaths: (impId) => buildImpPaths(ctx.dataDir, impId),
    currentDrivePath: buildSystemDrivePath(ctx.dataDir, ctx.oldDrive),
  });

  expect(removed).toStrictEqual([]);
});

test('it removes a drive that no snapshot and no open wake names', async () => {
  const ctx = await setupTest();

  const drive = 'd3'.repeat(32);

  ctx.createSystemDrive(drive);

  const removed = await removeUnusedDrives(ctx.db, {
    dataDir: ctx.dataDir,
    findPaths: (impId) => buildImpPaths(ctx.dataDir, impId),
    currentDrivePath: buildSystemDrivePath(ctx.dataDir, ctx.oldDrive),
  });

  expect(removed).toStrictEqual([`${drive}.squashfs`]);
});

test('it keeps the system drive of a snapshot with only a labelled file hold', async () => {
  const ctx = await createTestArtifacts();

  const oldDrive = buildSystemDrivePath(ctx.dataDir, 'd1'.repeat(32));
  const next = buildSystemDrivePath(ctx.dataDir, 'd2'.repeat(32));

  mkdirSync(dirname(oldDrive), { recursive: true });
  writeFileSync(oldDrive, 'system drive');
  writeFileSync(next, 'next system drive');

  const sleep = await seedSleepMemory(
    ctx,
    'ash',
    1234,
    buildMockHostIdentity({ systemDrivePath: oldDrive }),
  );

  await ctx.db
    .transaction()
    .execute((trx) =>
      writeArtifactHold(trx, sleep.id, { holder: 'checkpoints:ash', label: 'memory' }),
    );

  await ctx.artifacts.releaseArtifact(sleep.id, { tag: buildSleepTag('ash') });

  const removed = await removeUnusedDrives(ctx.db, {
    dataDir: ctx.dataDir,
    findPaths: (impId) => buildImpPaths(ctx.dataDir, impId),
    currentDrivePath: next,
  });

  expect({ removed, oldDriveExists: existsSync(oldDrive) }).toStrictEqual({
    removed: [],
    oldDriveExists: true,
  });
});
