import { expect, mock, onTestFinished, test } from 'bun:test';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import { adoptCheckpoint } from '../../platform/db/checkpoint-record';
import { createImage } from '../../platform/db/create-image';
import { createImp } from '../../platform/db/list-imps';
import { buildMockNewCheckpoint } from '../../test-utils/imp-ops/build-mock-new-checkpoint';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { buildMockImpDiskUsage } from '../../test-utils/vm/build-mock-imp-disk-usage';
import { createTestArtifacts } from '../../test-utils/vm/create-test-artifacts';
import { makeStubSlowMeasure } from '../../test-utils/vm/make-stub-slow-measure';
import { seedSleepMemory } from '../../test-utils/vm/seed-sleep-memory';
import { createDiskUsageCache } from './disk-usage-cache';
import type { DiskUsageReport, StorageBackend } from './storage-backend';

async function setupTest() {
  const database = await createTestDatabase();

  return { db: database.db };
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

  const checkpoint = await adoptCheckpoint(ctx.db, buildMockNewCheckpoint({ impId: imp.id }));

  const measureUsage = mock<StorageBackend['measureUsage']>(() =>
    Promise.resolve({ imps: new Map(), isPartial: false }),
  );

  const cache = createDiskUsageCache({
    db: ctx.db,
    storage: { measureUsage },
    now: Date.now,
  });

  onTestFinished(() => {
    cache.stop();
  });

  await cache.runPass();

  expect(measureUsage).toHaveBeenCalledExactlyOnceWith([
    { impId: imp.id, checkpointIds: [checkpoint.id], sleepKeys: [] },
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

  const cache = createDiskUsageCache({ db: ctx.db, storage: { measureUsage }, now: Date.now });

  onTestFinished(() => {
    cache.stop();
  });

  await cache.runPass();

  expect(measureUsage).toHaveBeenCalledExactlyOnceWith([
    { impId: imp.id, checkpointIds: [], sleepKeys: [slept.storageKey] },
  ]);
});

test('it keeps each count with the time its pass started', async () => {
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

  const usage = buildMockImpDiskUsage();
  const clock = createFakeClock({ startMs: 5000 });

  const measureUsage = makeStubSlowMeasure(clock, 4000, {
    imps: new Map([[imp.id, usage]]),
    isPartial: true,
  });

  const cache = createDiskUsageCache({
    db: ctx.db,
    storage: { measureUsage },
    now: clock.now,
  });

  onTestFinished(() => {
    cache.stop();
  });

  await cache.runPass();

  expect(cache.read(imp.id)).toStrictEqual({
    exclusiveBytes: usage.exclusiveBytes,
    sharedBytes: usage.sharedBytes,
    isUpperBound: false,
    isPartial: true,
    measuredAt: new Date(5000),
  });
});

test('it reads no count for an imp before the first pass', async () => {
  const ctx = await setupTest();

  const cache = createDiskUsageCache({
    db: ctx.db,
    storage: { measureUsage: () => Promise.resolve({ imps: new Map(), isPartial: false }) },
    now: Date.now,
  });

  onTestFinished(() => {
    cache.stop();
  });

  expect(cache.read('dev')).toBeUndefined();
});

test('it totals what every imp takes on its own', async () => {
  const ctx = await setupTest();

  const image = await createImage(ctx.db, {
    name: 'base',
    ref: 'imp/base:latest',
    digest: 'sha256:0000',
    sizeBytes: 1024,
  });

  const dev = await createImp(ctx.db, {
    name: 'dev',
    imageName: image.name,
    imageArtifactId: image.id,
    imageDigest: image.digest,
    vcpus: 1,
    memoryMib: 512,
    slot: 0,
    ip: '10.66.0.2',
  });

  const ci = await createImp(ctx.db, {
    name: 'ci',
    imageName: image.name,
    imageArtifactId: image.id,
    imageDigest: image.digest,
    vcpus: 1,
    memoryMib: 512,
    slot: 1,
    ip: '10.66.0.3',
  });

  const cache = createDiskUsageCache({
    db: ctx.db,
    storage: {
      measureUsage: () =>
        Promise.resolve({
          imps: new Map([
            [dev.id, buildMockImpDiskUsage({ exclusiveBytes: 10 })],
            [ci.id, buildMockImpDiskUsage({ exclusiveBytes: 32 })],
          ]),
          isPartial: false,
        }),
    },
    now: Date.now,
  });

  onTestFinished(() => {
    cache.stop();
  });

  await cache.runPass();

  expect(cache.readExclusiveTotal()).toBe(42);
});

test('it shares a pass under way with a second caller', async () => {
  const ctx = await setupTest();

  const measured = Promise.withResolvers<DiskUsageReport>();

  onTestFinished(() => {
    measured.resolve({ imps: new Map(), isPartial: false });
  });

  const measureUsage = mock<StorageBackend['measureUsage']>(() => measured.promise);

  const cache = createDiskUsageCache({
    db: ctx.db,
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
    db: ctx.db,
    storage: { measureUsage },
    now: Date.now,
  });

  onTestFinished(() => {
    cache.stop();
  });

  await cache.runPass();

  measureUsage.mockImplementation(() => Promise.reject(new Error('pool gone')));

  await cache.runPass();

  expect(cache.read(imp.id)?.exclusiveBytes).toBe(10);
});

test('it logs a pass that fails', async () => {
  const ctx = await setupTest();

  const logs = captureImpdLogs();

  const cache = createDiskUsageCache({
    db: ctx.db,
    storage: { measureUsage: () => Promise.reject(new Error('pool gone')) },
    now: Date.now,
  });

  onTestFinished(() => {
    cache.stop();
  });

  await cache.runPass();

  expect(logs).toStrictEqual(['WARNING impd.disk disk usage: pool gone']);
});

test('it keeps the last count of an imp a cut-short pass did not reach', async () => {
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

  const clock = { durationMs: 1000 };

  const measureUsage = mock<StorageBackend['measureUsage']>(() =>
    Promise.resolve({
      imps: new Map([[imp.id, buildMockImpDiskUsage({ exclusiveBytes: 10 })]]),
      isPartial: false,
    }),
  );

  const cache = createDiskUsageCache({
    db: ctx.db,
    storage: { measureUsage },
    now: () => clock.durationMs,
  });

  onTestFinished(() => {
    cache.stop();
  });

  await cache.runPass();

  clock.durationMs = 9000;

  measureUsage.mockImplementation(() => Promise.resolve({ imps: new Map(), isPartial: true }));

  await cache.runPass();

  expect(cache.read(imp.id)).toMatchObject({
    exclusiveBytes: 10,
    isPartial: false,
    measuredAt: new Date(1000),
  });
});

test('it stamps a count with the time its pass started, not the time it ended', async () => {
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

  const clock = { durationMs: 1000 };

  const cache = createDiskUsageCache({
    db: ctx.db,
    storage: {
      measureUsage: () => {
        clock.durationMs = 9000;

        return Promise.resolve({
          imps: new Map([[imp.id, buildMockImpDiskUsage()]]),
          isPartial: false,
        });
      },
    },
    now: () => clock.durationMs,
  });

  onTestFinished(() => {
    cache.stop();
  });

  await cache.runPass();

  expect(cache.read(imp.id)?.measuredAt).toStrictEqual(new Date(1000));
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
    db: ctx.db,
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
    db: ctx.db,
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

  const clock = createFakeClock();

  const cache = createDiskUsageCache({
    db: ctx.db,
    storage: {
      measureUsage: () =>
        Promise.resolve({
          imps: new Map([[imp.id, buildMockImpDiskUsage()]]),
          isPartial: false,
        }),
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

  const measuredAt = await waitFor(
    () => {
      const found = cache.read(imp.id)?.measuredAt;

      if (found?.getTime() !== 19_000) {
        throw new Error(`last count: ${found?.toISOString() ?? 'none'}`);
      }

      return found;
    },
    { timeoutMs: 1000 },
  );

  expect(measuredAt).toStrictEqual(new Date(19_000));
});

test('it cancels a pending refresh when it stops', async () => {
  const ctx = await setupTest();

  const cancel = mock<() => void>();

  const cache = createDiskUsageCache({
    db: ctx.db,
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
    db: ctx.db,
    storage: { measureUsage: () => Promise.resolve({ imps: new Map(), isPartial: false }) },
    startTimer,
    now: Date.now,
  });

  cache.stop();
  cache.requestRefresh();

  expect(startTimer).not.toHaveBeenCalled();
});
