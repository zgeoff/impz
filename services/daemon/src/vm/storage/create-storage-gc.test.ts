import { expect, mock, onTestFinished, test } from 'bun:test';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStreamRunner, runCommand } from '@impz/process-bun';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { createSecretFiles } from '../../network/broker/secrets/secret-files';
import { createImage } from '../../platform/db/create-image';
import { writeMoveTicket } from '../../platform/db/read-move-ticket';
import { buildCredentialGoneError } from '../../platform/errors/build-credential-gone-error';
import { runChecked } from '../../platform/process/run-checked';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildMockMoveTicketRow } from '../../test-utils/imp-ops/build-mock-move-ticket-row';
import { buildMockNewImage } from '../../test-utils/imps/build-mock-new-image';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { buildStubZfs } from '../../test-utils/vm/build-stub-zfs';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { buildImagePaths } from './build-imp-paths';
import { createStorageGc } from './create-storage-gc';
import { createXfsBackend } from './create-xfs-backend';
import { readLiveStorage } from './read-live-storage';
import { createStorageGate } from './storage-gate';
import { createZfsBackend } from './zfs/zfs-backend';

function setupTest(
  options: Readonly<{ cloneFile?: (source: string, target: string) => Promise<void> }> = {},
) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return startTestImpd(stack, {
    createStorage: (dataDir) =>
      createXfsBackend({
        run: runCommand,
        now: Date.now,
        dataDir,
        cloneFile:
          options.cloneFile ??
          (async (source, target) => {
            await runChecked(['cp', '--sparse=always', source, target], {}, runCommand);
          }),
      }),
  });
}

test('it lists what a sweep would drop and keep in a dry run, and removes nothing', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'dev' });

  const lost = buildTestVmPaths(ctx.dataDir, 'lost');

  await mkdir(lost.directory, { recursive: true });
  await writeFile(lost.disk, 'disk');

  const done = buildTestVmPaths(ctx.dataDir, 'done');

  await mkdir(done.runDir, { recursive: true });

  const listed = await ctx.client.system.gc({ dryRun: true });

  expect(listed).toMatchObject({
    dryRun: true,
    dropped: [{ kind: 'imp', id: 'done' }],
    kept: [{ kind: 'imp', id: 'lost', location: lost.directory }],
  });

  expect(existsSync(done.directory)).toBeTrue();
});

test('it spares the working disk of a set ticket that carries checkpoints while the ticket lives, and drops the one of a ticket that is gone', async () => {
  const ctx = await setupTest();

  await writeMoveTicket(
    ctx.db,
    buildMockMoveTicketRow({ id: 'live', kind: 'set', checkpoints: 2, checkpoint_bytes: 4096 }),
  );

  await mkdir(buildTestVmPaths(ctx.dataDir, 'replay-live').runDir, { recursive: true });
  await mkdir(buildTestVmPaths(ctx.dataDir, 'replay-gone').runDir, { recursive: true });

  const swept = await ctx.client.system.gc({ orphans: true });

  expect({
    dropped: swept.dropped.map((orphan) => orphan.id),
    kept: swept.kept?.map((orphan) => orphan.id),
    isLiveThere: existsSync(buildTestVmPaths(ctx.dataDir, 'replay-live').directory),
  }).toStrictEqual({ dropped: ['replay-gone'], kept: [], isLiveThere: true });
});

test('it removes what a destroy left and keeps an imp no row names', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  const lost = buildTestVmPaths(ctx.dataDir, 'lost');

  await mkdir(lost.directory, { recursive: true });
  await writeFile(lost.disk, 'disk');
  await mkdir(buildTestVmPaths(ctx.dataDir, 'done').runDir, { recursive: true });

  const swept = await ctx.client.system.gc({});

  expect(swept).toMatchObject({
    dryRun: false,
    dropped: [{ kind: 'imp', id: 'done' }],
    kept: [{ kind: 'imp', id: 'lost', location: lost.directory }],
  });

  expect(readdirSync(join(ctx.dataDir, 'imps'))).toIncludeSameMembers([dev.id, 'lost']);
});

test('it lists an imp no row names as dropped in a dry run with orphans, and keeps its disk', async () => {
  const ctx = await setupTest();

  const lost = buildTestVmPaths(ctx.dataDir, 'lost');

  await mkdir(lost.directory, { recursive: true });
  await writeFile(lost.disk, 'disk');

  const listed = await ctx.client.system.gc({ dryRun: true, orphans: true });

  expect(listed).toStrictEqual({ dryRun: true, dropped: [{ kind: 'imp', id: 'lost' }], kept: [] });
  expect(existsSync(lost.disk)).toBeTrue();
});

test('it removes an imp no row names when asked for orphans, and keeps a live imp', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  const lost = buildTestVmPaths(ctx.dataDir, 'lost');

  await mkdir(lost.directory, { recursive: true });
  await writeFile(lost.disk, 'disk');

  const removed = await ctx.client.system.gc({ orphans: true });

  expect(removed).toStrictEqual({
    dryRun: false,
    dropped: [{ kind: 'imp', id: 'lost' }],
    kept: [],
  });

  expect(readdirSync(join(ctx.dataDir, 'imps'))).toStrictEqual([dev.id]);
});

test('it keeps every orphan of a lost database through start, the hourly pass and impz system gc', async () => {
  const ctx = await setupTest();

  const logs = captureImpdLogs();

  const gc = createStorageGc({
    db: ctx.db,
    storage: ctx.storage,
    storageGate: ctx.impd.storageGate,
  });

  await Bun.write(join(ctx.dataDir, 'images', 'old', 'rootfs.ext4'), 'rootfs');

  for (const impId of ['a', 'b']) {
    const paths = ctx.storage.resolveImpPaths(impId);

    await ctx.storage.createImpDisk(impId, { kind: 'empty' });
    await Bun.write(join(paths.checkpointsDir, `cp-${impId}`, 'disk.ext4'), 'checkpoint');
    await Bun.write(paths.vmstate, 'vmstate');
    await Bun.write(paths.snapshotMeta, '{}');
  }

  const first = ctx.storage.resolveImpPaths('a');
  const second = ctx.storage.resolveImpPaths('b');

  const live = await readLiveStorage(ctx.db);

  await ctx.storage.start(live);
  await gc.runScheduled();
  await gc.runScheduled();

  const manual = await gc.runGc({ isDryRun: false, isOrphans: false });

  expect([
    first.disk,
    first.vmstate,
    first.snapshotMeta,
    join(first.checkpointsDir, 'cp-a'),
    second.disk,
    second.vmstate,
    second.snapshotMeta,
    join(second.checkpointsDir, 'cp-b'),
    join(ctx.dataDir, 'images', 'old', 'rootfs.ext4'),
  ]).toSatisfyAll((path: string) => existsSync(path));

  expect(manual.dropped).toStrictEqual([]);

  expect(manual.kept?.map((orphan) => `${orphan.kind} ${orphan.id}`)).toStrictEqual([
    'image old',
    'imp a',
    'imp b',
  ]);

  const lines = logs.filter((line) => line.startsWith('INFO impd.gc '));

  expect(lines.filter((line) => line.includes('kept orphan imp a '))).toHaveLength(1);
  expect(lines.filter((line) => line.includes('kept orphan imp b '))).toHaveLength(1);
  expect(lines.filter((line) => line.includes('kept orphan image old '))).toHaveLength(1);
  expect(lines.filter((line) => line.includes('kept 3 orphans'))).toHaveLength(2);
  expect(lines).toHaveLength(5);
});

test('it keeps what a lost database leaves on ZFS through the hourly pass and impz system gc', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'storage-gc-zfs-'));

  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

  const database = await createTestDatabase();

  const zfs = buildStubZfs({ root: 'tank/imp', rootDir: dataDir });
  const logs = captureImpdLogs();

  const backend = createZfsBackend({
    streams: createStreamRunner(),
    dataDir,
    root: 'tank/imp',
    run: zfs.run,
    readMounts: zfs.readMounts,
    readModuleVersion: () => '2.4.4',
  });

  const live = await readLiveStorage(database.db);

  await backend.start(live);
  await backend.writeArtifactTree('old', () => Promise.resolve());
  await backend.createImpDisk('a', { kind: 'empty' });
  await backend.captureArtifactDisk('cp-1', 'a');
  await Bun.write(backend.resolveImpPaths('a').vmstate, 'vmstate');

  const gc = createStorageGc({
    db: database.db,
    storage: backend,
    storageGate: createStorageGate(),
  });

  await gc.runScheduled();

  const manual = await gc.runGc({ isDryRun: false, isOrphans: false });

  await backend.waitForReclaim();

  expect(manual.dropped).toStrictEqual([]);

  expect(zfs.listDatasets()).toIncludeAllMembers([
    'tank/imp/disks/a',
    'tank/imp/artifacts/old',
    'tank/imp/artifacts/cp-1',
  ]);

  expect(zfs.listSnapshots()).toStrictEqual([expect.stringMatching(/^tank\/imp\/disks\/a@fork-/u)]);
  expect(existsSync(backend.resolveImpPaths('a').vmstate)).toBeTrue();

  const lines = logs.filter((line) => line.startsWith('INFO impd.gc '));

  expect(lines).toHaveLength(4);

  expect(lines[0]).toMatch(
    /^INFO impd\.gc kept orphan imp a \(tank\/imp\/disks\/a\): .+snapshots: fork-.+$/u,
  );

  expect(lines.filter((line) => line.includes('kept orphan artifact '))).toHaveLength(2);
});

test('it waits for a checkpoint whose clone exists before its row', async () => {
  const gate = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();

  onTestFinished(() => {
    gate.resolve();
  });

  const hold = { reached: () => {}, gate: Promise.resolve() };

  const ctx = await setupTest({
    cloneFile: async (source, target) => {
      await runChecked(['cp', '--sparse=always', source, target], {}, runCommand);

      hold.reached();

      await hold.gate;
    },
  });

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'dev' });

  hold.reached = reached.resolve;
  hold.gate = gate.promise;

  const checkpoint = ctx.client.checkpoints.create({ name: 'dev', label: 'held' });

  await reached.promise;

  const gc = ctx.client.system.gc({});

  await waitFor(() => {
    expect(ctx.impd.storageGate.countWaiting()).toBe(1);
  });

  const inFlight = ctx.impd.storageGate.countInFlight();

  gate.resolve();

  const made = await checkpoint;
  const swept = await gc;
  const listed = await ctx.client.checkpoints.list({ name: 'dev' });

  // the imp's lock and the capture of the checkpoint's files each join the gate
  expect(inFlight).toBe(2);
  expect(swept.dropped).toStrictEqual([]);
  expect(listed.map((one) => one.id)).toStrictEqual([made.id]);
});

test('it waits with orphans for an imp whose disk exists before its row', async () => {
  const gate = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();

  onTestFinished(() => {
    gate.resolve();
  });

  const ctx = await setupTest({
    cloneFile: async (source, target) => {
      await runChecked(['cp', '--sparse=always', source, target], {}, runCommand);

      reached.resolve();

      await gate.promise;
    },
  });

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  const created = createReadyImp(ctx.client, { name: 'dev' });

  await reached.promise;

  const gc = ctx.client.system.gc({ orphans: true });

  await waitFor(() => {
    expect(ctx.impd.storageGate.countWaiting()).toBe(1);
  });

  const inFlight = ctx.impd.storageGate.countInFlight();

  gate.resolve();

  const dev = await created;
  const swept = await gc;

  expect(inFlight).toBe(1);
  expect(swept).toStrictEqual({ dryRun: false, dropped: [], kept: [] });
  expect(existsSync(buildTestVmPaths(ctx.dataDir, dev.id).disk)).toBeTrue();
});

test('it waits with orphans for a destroy that holds the gate', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  const stop = ctx.fake.hold('stop');

  onTestFinished(() => {
    stop.release();
  });

  const destroyed = ctx.client.imps.destroy({ name: 'dev' });

  await stop.reached;

  const gc = ctx.client.system.gc({ orphans: true });

  await waitFor(() => {
    expect(ctx.impd.storageGate.countWaiting()).toBe(1);
  });

  const inFlight = ctx.impd.storageGate.countInFlight();
  const diskWhileWaiting = existsSync(buildTestVmPaths(ctx.dataDir, dev.id).disk);

  stop.release();

  await destroyed;

  const swept = await gc;

  expect(inFlight).toBe(1);
  expect(diskWhileWaiting).toBeTrue();
  expect(swept).toStrictEqual({ dryRun: false, dropped: [], kept: [] });
  expect(readdirSync(join(ctx.dataDir, 'imps'))).toStrictEqual([]);
});

test('it refuses impz system gc while operations keep storage busy', async () => {
  const database = await createTestDatabase();

  const storageGate = createStorageGate();
  const stuck = Promise.withResolvers<void>();

  onTestFinished(() => {
    stuck.resolve();
  });

  ignoreRejection(
    storageGate.join(() => stuck.promise),
    'the task only holds the gate until the test ends',
  );

  const gc = createStorageGc({
    db: database.db,
    storage: { dropUnnamed: mock() },
    storageGate,
    manualWaitMs: 0,
  });

  await expect(gc.runGc({ isDryRun: false, isOrphans: false })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: 'storage is busy (1 operations in flight, a backup run among them perhaps); try again',
  });
});

test('it logs and skips the hourly pass while operations keep storage busy', async () => {
  const database = await createTestDatabase();

  const storageGate = createStorageGate();
  const stuck = Promise.withResolvers<void>();

  onTestFinished(() => {
    stuck.resolve();
  });

  ignoreRejection(
    storageGate.join(() => stuck.promise),
    'the task only holds the gate until the test ends',
  );

  const dropUnnamed = mock();
  const logs = captureImpdLogs();

  const gc = createStorageGc({
    db: database.db,
    storage: { dropUnnamed },
    storageGate,
    scheduledWaitMs: 0,
  });

  await gc.runScheduled();

  expect(logs).toStrictEqual(['INFO impd.gc storage stayed busy; the next pass tries again']);
  expect(dropUnnamed).not.toHaveBeenCalled();
});

test('it leaves the secret values kept aside out of a GC that does not ask for them', async () => {
  const ctx = await setupTest();

  const files = createSecretFiles(ctx.dataDir);

  files.write('late.b2', 'npm_LATE');
  files.keepOrphansExcept(new Set(), new Date('2026-10-04T05:30:00.000Z'));

  const unasked = await ctx.client.system.gc({ orphans: true });

  invariant(unasked.kept);

  expect(unasked.kept).not.toPartiallyContain({ kind: 'secrets' });
  expect(unasked.dropped).not.toPartiallyContain({ kind: 'secrets' });
});

test('it lists the secret values kept aside when asked', async () => {
  const ctx = await setupTest();

  const files = createSecretFiles(ctx.dataDir);

  files.write('late.b2', 'npm_LATE');

  const kept = files.keepOrphansExcept(new Set(), new Date('2026-10-04T05:30:00.000Z'));

  const listed = await ctx.client.system.gc({ secretFiles: true });

  invariant(kept.directory !== null);

  expect(listed.kept?.filter((orphan) => orphan.kind === 'secrets')).toStrictEqual([
    {
      kind: 'secrets',
      id: '2026-10-04T05-30-00.000Z',
      location: kept.directory,
      bytes: 8,
      createdAt: new Date('2026-10-04T05:30:00.000Z'),
      snapshots: [],
      files: ['late.b2'],
    },
  ]);
});

test('it only lists the secret values kept aside when asked for orphans alone', async () => {
  const ctx = await setupTest();

  const files = createSecretFiles(ctx.dataDir);

  files.write('late.b2', 'npm_LATE');

  const kept = files.keepOrphansExcept(new Set(), new Date('2026-10-04T05:30:00.000Z'));

  const orphans = await ctx.client.system.gc({ secretFiles: true, orphans: true });

  invariant(orphans.kept);

  expect(orphans.kept).toPartiallyContain({ kind: 'secrets', id: '2026-10-04T05-30-00.000Z' });
  expect(orphans.dropped).not.toPartiallyContain({ kind: 'secrets' });

  invariant(kept.directory !== null);

  expect(existsSync(kept.directory)).toBeTrue();
});

test('it lists the secret values kept aside as dropped in a dry run told to remove them', async () => {
  const ctx = await setupTest();

  const files = createSecretFiles(ctx.dataDir);

  files.write('late.b2', 'npm_LATE');

  const kept = files.keepOrphansExcept(new Set(), new Date('2026-10-04T05:30:00.000Z'));

  const dry = await ctx.client.system.gc({
    secretFiles: true,
    removeSecretFiles: true,
    orphans: true,
    dryRun: true,
  });

  invariant(kept.directory !== null);

  expect(dry.dropped).toStrictEqual([{ kind: 'secrets', id: '2026-10-04T05-30-00.000Z' }]);
  expect(existsSync(kept.directory)).toBeTrue();
});

test('it removes the secret values kept aside when told to with orphans', async () => {
  const ctx = await setupTest();

  const files = createSecretFiles(ctx.dataDir);

  files.write('late.b2', 'npm_LATE');

  const kept = files.keepOrphansExcept(new Set(), new Date('2026-10-04T05:30:00.000Z'));
  const lines = captureImpdLogs();

  const removed = await ctx.client.system.gc({
    secretFiles: true,
    removeSecretFiles: true,
    orphans: true,
  });

  invariant(kept.directory !== null);

  expect(removed.dropped).toStrictEqual([{ kind: 'secrets', id: '2026-10-04T05-30-00.000Z' }]);
  expect(lines).toContain(`INFO impd.gc removed kept secret values ${kept.directory}`);
  expect(existsSync(kept.directory)).toBeFalse();
  expect(files.listKept()).toStrictEqual([]);
});

test('it runs its guard once, in the sweep, with secret values to remove as well', async () => {
  const ctx = await setupTest();

  const gc = createStorageGc({
    db: ctx.db,
    storage: ctx.storage,
    storageGate: ctx.impd.storageGate,
  });

  const checks = { count: 0 };

  await gc.runGc({
    isDryRun: false,
    isOrphans: true,
    isRemoveSecretFiles: true,
    guard: () => {
      checks.count += 1;

      return Promise.resolve({ principal: buildMockPrincipal(), nowMs: 0 });
    },
  });

  expect(checks.count).toBe(1);
});

test('it refuses an XFS collection whose credential went while it waited on the gate, and removes nothing', async () => {
  const ctx = await setupTest();

  const lost = buildTestVmPaths(ctx.dataDir, 'lost');

  await mkdir(lost.directory, { recursive: true });
  await writeFile(lost.disk, 'disk');

  const stuck = Promise.withResolvers<void>();

  onTestFinished(() => {
    stuck.resolve();
  });

  ignoreRejection(
    ctx.impd.storageGate.join(() => stuck.promise),
    'the task only holds the gate until the test ends',
  );

  const gc = createStorageGc({
    db: ctx.db,
    storage: ctx.storage,
    storageGate: ctx.impd.storageGate,
    manualWaitMs: 5000,
  });

  const live = { isGone: false };

  const refused = gc.runGc({
    isDryRun: false,
    isOrphans: true,
    guard: () =>
      live.isGone
        ? Promise.reject(buildCredentialGoneError())
        : Promise.resolve({ principal: buildMockPrincipal(), nowMs: 0 }),
  });

  live.isGone = true;

  stuck.resolve();

  await expect(refused).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  expect(existsSync(lost.disk)).toBeTrue();
});

test('it checks a ZFS collection after the sweep lists the pool and before its first destroy, and a refusal destroys nothing', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'storage-gc-zfs-'));

  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

  const database = await createTestDatabase();

  const zfs = buildStubZfs({ root: 'tank/imp', rootDir: dataDir });
  const commands: string[] = [];

  const backend = createZfsBackend({
    streams: createStreamRunner(),
    dataDir,
    root: 'tank/imp',
    run: (argv) => {
      commands.push(argv.slice(0, 2).join(' '));

      return zfs.run(argv);
    },
    readMounts: zfs.readMounts,
    readModuleVersion: () => '2.4.4',
  });

  const live = await readLiveStorage(database.db);

  await backend.start(live);
  await backend.createImpDisk('a', { kind: 'empty' });

  const gc = createStorageGc({
    db: database.db,
    storage: backend,
    storageGate: createStorageGate(),
  });

  const seen: string[][] = [];

  // only the collection's own commands count
  commands.length = 0;

  const refused = gc.runGc({
    isDryRun: false,
    isOrphans: true,
    guard: () => {
      seen.push([...commands]);

      return Promise.reject(buildCredentialGoneError());
    },
  });

  const [settled] = await Promise.allSettled([refused]);

  const ranBefore = seen.flat();
  const reason: unknown = settled.status === 'rejected' ? settled.reason : null;

  expect({
    settled: reason,
    isListed: ranBefore.includes('zfs list'),
    isDestroyed: commands.some((command) => command === 'zfs destroy'),
    datasets: zfs.listDatasets(),
  }).toMatchObject({
    settled: { code: 'UNAUTHORIZED' },
    isListed: true,
    isDestroyed: false,
    datasets: expect.arrayContaining(['tank/imp/disks/a']),
  });
});

test('it reads the ZFS mount table before the check when an orphan imp folder is the only candidate, and a refusal keeps the folder', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'storage-gc-zfs-'));

  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

  const database = await createTestDatabase();

  const zfs = buildStubZfs({ root: 'tank/imp', rootDir: dataDir });
  const events: string[] = [];

  const backend = createZfsBackend({
    streams: createStreamRunner(),
    dataDir,
    root: 'tank/imp',
    run: zfs.run,
    readMounts: () => {
      events.push('mounts');

      return zfs.readMounts();
    },
    readModuleVersion: () => '2.4.4',
  });

  const live = await readLiveStorage(database.db);

  await backend.start(live);

  const orphan = backend.resolveImpPaths('orphan').directory;

  await mkdir(orphan, { recursive: true });

  const gc = createStorageGc({
    db: database.db,
    storage: backend,
    storageGate: createStorageGate(),
  });

  events.length = 0;

  const [settled] = await Promise.allSettled([
    gc.runGc({
      isDryRun: false,
      isOrphans: true,
      guard: () => {
        events.push('check');

        return Promise.reject(buildCredentialGoneError());
      },
    }),
  ]);

  const reason: unknown = settled.status === 'rejected' ? settled.reason : null;

  expect({
    settled: reason,
    events,
    isFolderKept: existsSync(orphan),
  }).toMatchObject({
    settled: { code: 'UNAUTHORIZED' },
    events: ['mounts', 'check'],
    isFolderKept: true,
  });
});
