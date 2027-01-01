import { expect, mock, onTestFinished, test } from 'bun:test';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import { createImage } from '../../services/images/storage/create-image';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { createImp } from '../../test-utils/platform/create-imp';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { buildMockImpDiskUsage } from '../../test-utils/vm/build-mock-imp-disk-usage';
import { createTestArtifacts } from '../../test-utils/vm/create-test-artifacts';
import { seedSleepMemory } from '../../test-utils/vm/seed-sleep-memory';
import type { DiskUsageReport, StorageBackend } from '../../vm/storage/storage-backend';
import { createDiskUsageCache } from './disk-usage-cache';

async function setupTest() {
  const database = await createTestDatabase();

  return { db: database.db, listCheckpointIDs: () => Promise.resolve([]) };
}

test('it measures every imp with its checkpoints', async () => {
  const ctx = await setupTest();

  const image = await createImage(ctx.db, {
    name: 'base',
    ref: 'imp/base:latest',
    digest: 'sha256:0000',
    sizeBytes: 1024,
  });

  const imp = await createImp(ctx.db, {
    name: 'dev',
    imageName: image.name,
    imageArtifactId: image.id,
    imageDigest: image.digest,
    vcpus: 1,
    memoryMib: 512,
    slot: 0,
    ip: '10.66.0.2',
  });

  const measureUsage = mock<StorageBackend['measureUsage']>(() =>
    Promise.resolve({ imps: new Map(), isPartial: false }),
  );

  const cache = createDiskUsageCache({
    ...ctx,
    listCheckpointIDs: (impID) => Promise.resolve([`cp-of-${impID}`]),
    storage: { measureUsage },
    now: Date.now,
  });

  onTestFinished(() => {
    cache.stop();
  });

  await cache.runPass();

  expect(measureUsage).toHaveBeenCalledExactlyOnceWith([
    { impId: imp.id, checkpointIds: [`cp-of-${imp.id}`], sleepKeys: [] },
  ]);
});

test('it measures an imp with the sleep artifacts that hold its memory', async () => {
  const ctx = await createTestArtifacts();

  const image = await createImage(ctx.db, {
    name: 'base',
    ref: 'imp/base:latest',
    digest: 'sha256:0000',
    sizeBytes: 1024,
  });

  const imp = await createImp(ctx.db, {
    name: 'dev',
    imageName: image.name,
    imageArtifactId: image.id,
    imageDigest: image.digest,
    vcpus: 1,
    memoryMib: 512,
    slot: 0,
    ip: '10.66.0.2',
  });

  const slept = await seedSleepMemory(ctx, imp.id, 1234, {
    firecrackerVersion: 'v1.17.0',
    snapshotVersion: 'v12.0.0',
    hostKernel: 'test',
    guestKernel: 'k',
    systemDrive: 'd1',
  });

  const measureUsage = mock<StorageBackend['measureUsage']>(() =>
    Promise.resolve({ imps: new Map(), isPartial: false }),
  );

  const cache = createDiskUsageCache({
    db: ctx.db,
    listCheckpointIDs: () => Promise.resolve([]),
    storage: { measureUsage },
    now: Date.now,
  });

  onTestFinished(() => {
    cache.stop();
  });

  await cache.runPass();

  expect(measureUsage).toHaveBeenCalledExactlyOnceWith([
    { impId: imp.id, checkpointIds: [], sleepKeys: [slept.storageKey] },
  ]);
});

test.each([
  { title: 'a whole pass as it is', isPartial: false, isUpperBound: false },
  { title: 'a cut-short pass as an upper bound', isPartial: true, isUpperBound: true },
])('it keeps what the destroy of an imp frees from $title', async (row) => {
  const ctx = await setupTest();

  const image = await createImage(ctx.db, {
    name: 'base',
    ref: 'imp/base:latest',
    digest: 'sha256:0000',
    sizeBytes: 1024,
  });

  const imp = await createImp(ctx.db, {
    name: 'dev',
    imageName: image.name,
    imageArtifactId: image.id,
    imageDigest: image.digest,
    vcpus: 1,
    memoryMib: 512,
    slot: 0,
    ip: '10.66.0.2',
  });

  const cache = createDiskUsageCache({
    ...ctx,
    storage: {
      measureUsage: () =>
        Promise.resolve({
          imps: new Map([[imp.id, buildMockImpDiskUsage({ exclusiveBytes: 10 })]]),
          isPartial: row.isPartial,
        }),
    },
    now: Date.now,
  });

  onTestFinished(() => {
    cache.stop();
  });

  await cache.runPass();

  expect(cache.read(imp.id)).toStrictEqual({ bytes: 10, isUpperBound: row.isUpperBound });
});

test('it reads no count for an imp before the first pass', async () => {
  const ctx = await setupTest();

  const cache = createDiskUsageCache({
    ...ctx,
    storage: { measureUsage: () => Promise.resolve({ imps: new Map(), isPartial: false }) },
    now: Date.now,
  });

  onTestFinished(() => {
    cache.stop();
  });

  expect(cache.read('dev')).toBeUndefined();
});

test('it shares a pass under way with a second caller', async () => {
  const ctx = await setupTest();

  const measured = Promise.withResolvers<DiskUsageReport>();

  onTestFinished(() => {
    measured.resolve({ imps: new Map(), isPartial: false });
  });

  const measureUsage = mock<StorageBackend['measureUsage']>(() => measured.promise);

  const cache = createDiskUsageCache({
    ...ctx,
    storage: { measureUsage },
    now: Date.now,
  });

  onTestFinished(() => {
    cache.stop();
  });

  const first = cache.runPass();
  const second = cache.runPass();

  measured.resolve({ imps: new Map(), isPartial: false });

  await Promise.all([first, second]);

  expect(measureUsage).toHaveBeenCalledOnce();
});

test('it keeps the last count when a pass fails', async () => {
  const ctx = await setupTest();

  const image = await createImage(ctx.db, {
    name: 'base',
    ref: 'imp/base:latest',
    digest: 'sha256:0000',
    sizeBytes: 1024,
  });

  const imp = await createImp(ctx.db, {
    name: 'dev',
    imageName: image.name,
    imageArtifactId: image.id,
    imageDigest: image.digest,
    vcpus: 1,
    memoryMib: 512,
    slot: 0,
    ip: '10.66.0.2',
  });

  const measureUsage = mock<StorageBackend['measureUsage']>(() =>
    Promise.resolve({
      imps: new Map([[imp.id, buildMockImpDiskUsage({ exclusiveBytes: 10 })]]),
      isPartial: false,
    }),
  );

  const cache = createDiskUsageCache({
    ...ctx,
    storage: { measureUsage },
    now: Date.now,
  });

  onTestFinished(() => {
    cache.stop();
  });

  await cache.runPass();

  measureUsage.mockImplementation(() => Promise.reject(new Error('pool gone')));

  await cache.runPass();

  expect(cache.read(imp.id)?.bytes).toBe(10);
});

test('it logs a pass that fails', async () => {
  const ctx = await setupTest();

  const logs = captureImpdLogs();

  const cache = createDiskUsageCache({
    ...ctx,
    storage: { measureUsage: () => Promise.reject(new Error('pool gone')) },
    now: Date.now,
  });

  onTestFinished(() => {
    cache.stop();
  });

  await cache.runPass();

  expect(logs).toStrictEqual(['WARNING impd.disk disk usage: pool gone']);
});

test('it keeps the last count of an imp a cut-short pass did not reach, as an upper bound', async () => {
  const ctx = await setupTest();

  const image = await createImage(ctx.db, {
    name: 'base',
    ref: 'imp/base:latest',
    digest: 'sha256:0000',
    sizeBytes: 1024,
  });

  const imp = await createImp(ctx.db, {
    name: 'dev',
    imageName: image.name,
    imageArtifactId: image.id,
    imageDigest: image.digest,
    vcpus: 1,
    memoryMib: 512,
    slot: 0,
    ip: '10.66.0.2',
  });

  const measureUsage = mock<StorageBackend['measureUsage']>(() =>
    Promise.resolve({
      imps: new Map([[imp.id, buildMockImpDiskUsage({ exclusiveBytes: 10 })]]),
      isPartial: false,
    }),
  );

  const cache = createDiskUsageCache({
    ...ctx,
    storage: { measureUsage },
    now: Date.now,
  });

  onTestFinished(() => {
    cache.stop();
  });

  await cache.runPass();

  measureUsage.mockImplementation(() => Promise.resolve({ imps: new Map(), isPartial: true }));

  await cache.runPass();

  expect(cache.read(imp.id)).toStrictEqual({ bytes: 10, isUpperBound: true });
});

test('it runs a refresh asked for during a pass as a pass of its own after it', async () => {
  const ctx = await setupTest();

  const firstReached = Promise.withResolvers<void>();
  const firstMeasured = Promise.withResolvers<DiskUsageReport>();
  const secondStarted = Promise.withResolvers<void>();

  onTestFinished(() => {
    firstMeasured.resolve({ imps: new Map(), isPartial: false });
  });

  const measureUsage = mock<StorageBackend['measureUsage']>(() => {
    secondStarted.resolve();

    return Promise.resolve({ imps: new Map(), isPartial: false });
  });

  measureUsage.mockImplementationOnce(() => {
    firstReached.resolve();

    return firstMeasured.promise;
  });

  const startTimer = mock<(fire: () => void, durationMs: number) => () => void>(() => () => {});

  const cache = createDiskUsageCache({
    ...ctx,
    storage: { measureUsage },
    startTimer,
    now: Date.now,
  });

  onTestFinished(() => {
    cache.stop();
  });

  const first = cache.runPass();

  await firstReached.promise;

  cache.requestRefresh();

  const fire = startTimer.mock.calls[0]?.[0];

  invariant(fire);
  fire();

  const callsDuringFirst = measureUsage.mock.calls.length;

  firstMeasured.resolve({ imps: new Map(), isPartial: false });

  await first;
  await secondStarted.promise;

  expect(callsDuringFirst).toBe(1);
  expect(measureUsage).toHaveBeenCalledTimes(2);
});

test('it starts one refresh timer for a burst of refresh requests', async () => {
  const ctx = await setupTest();

  const startTimer = mock<(fire: () => void, durationMs: number) => () => void>(() => () => {});

  const cache = createDiskUsageCache({
    ...ctx,
    storage: { measureUsage: () => Promise.resolve({ imps: new Map(), isPartial: false }) },
    startTimer,
    now: Date.now,
  });

  onTestFinished(() => {
    cache.stop();
  });

  cache.requestRefresh();
  cache.requestRefresh();
  cache.requestRefresh();

  expect(startTimer).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 10_000);
});

test('it starts a pass a full delay after a refresh asked for while an earlier one waits', async () => {
  const ctx = await setupTest();

  const clock = createFakeClock();
  const startedAtMs: number[] = [];

  const cache = createDiskUsageCache({
    ...ctx,
    storage: {
      measureUsage: () => {
        startedAtMs.push(clock.now());

        return Promise.resolve({ imps: new Map(), isPartial: false });
      },
    },
    now: clock.now,
    startTimer: clock.schedule,
  });

  onTestFinished(() => {
    cache.stop();
  });

  cache.requestRefresh();
  clock.advance(9000);
  cache.requestRefresh();
  clock.advance(1000);

  await cache.runPass();

  clock.advance(9000);

  await waitFor(() => {
    expect(startedAtMs).toStrictEqual([10_000, 19_000]);
  });
});

test('it cancels a pending refresh when it stops', async () => {
  const ctx = await setupTest();

  const cancel = mock<() => void>();

  const cache = createDiskUsageCache({
    ...ctx,
    storage: { measureUsage: () => Promise.resolve({ imps: new Map(), isPartial: false }) },
    startTimer: () => cancel,
    now: Date.now,
  });

  cache.requestRefresh();
  cache.stop();

  expect(cancel).toHaveBeenCalledOnce();
});

test('it starts no refresh after it stops', async () => {
  const ctx = await setupTest();

  const startTimer = mock<(fire: () => void, durationMs: number) => () => void>(() => () => {});

  const cache = createDiskUsageCache({
    ...ctx,
    storage: { measureUsage: () => Promise.resolve({ imps: new Map(), isPartial: false }) },
    startTimer,
    now: Date.now,
  });

  cache.stop();
  cache.requestRefresh();

  expect(startTimer).not.toHaveBeenCalled();
});
