import { expect, onTestFinished, test } from 'bun:test';
import { copyFile } from 'node:fs/promises';
import { runCommand } from '@impz/process-bun';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { listImages } from '../platform/db/create-image';
import { seedImageLastUsed } from '../test-utils/platform/seed-image-last-used';
import { buildStubStoragePressure } from '../test-utils/vm/build-stub-storage-pressure';
import { createXfsBackend } from '../vm/storage/create-xfs-backend';

async function setupTest(env: Readonly<Record<string, string>>) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const pressure = { usedBytes: 0, availableBytes: 100 * 1024 ** 3 };

  const harness = await startTestImpd(stack, {
    env,
    createStorage: (dataDir) => ({
      ...createXfsBackend({ dataDir, run: runCommand, now: Date.now, cloneFile: copyFile }),
      ...buildStubStoragePressure(pressure),
    }),
  });

  return { ...harness, pressure };
}

test('it evicts an unused image on its timer once the disk passes the high mark, with no image added', async () => {
  const ctx = await setupTest({
    IMP_IMAGE_EVICT_HIGH_PERCENT: '80',
    IMP_IMAGE_EVICT_LOW_PERCENT: '60',
  });

  await ctx.createTestImage('web-v1');

  await seedImageLastUsed(ctx, { atMs: 0 });

  ctx.pressure.usedBytes = 85 * 1024 ** 3;
  ctx.pressure.availableBytes = 15 * 1024 ** 3;

  await ctx.tickers.fire('image-eviction');

  const remaining = await listImages(ctx.db);

  expect(remaining).toStrictEqual([]);
});

test('it keeps an unused image on its timer while the disk is under the high mark', async () => {
  const ctx = await setupTest({
    IMP_IMAGE_EVICT_HIGH_PERCENT: '80',
    IMP_IMAGE_EVICT_LOW_PERCENT: '60',
  });

  await ctx.createTestImage('web-v1');

  await seedImageLastUsed(ctx, { atMs: 0 });

  ctx.pressure.usedBytes = 75 * 1024 ** 3;
  ctx.pressure.availableBytes = 25 * 1024 ** 3;

  await ctx.tickers.fire('image-eviction');

  const remaining = await listImages(ctx.db);

  expect(remaining.map((image) => image.name)).toStrictEqual(['web-v1']);
});

test('it runs the first eviction pass one minute after impd starts', async () => {
  const ctx = await setupTest({
    IMP_IMAGE_EVICT_HIGH_PERCENT: '80',
    IMP_IMAGE_EVICT_LOW_PERCENT: '60',
  });

  expect(ctx.tickers.readDelays()['image-eviction']).toBe(60_000);
});

test('it runs no eviction timer while the marks are unset', async () => {
  const ctx = await setupTest({});

  expect(ctx.tickers.readDelays()['image-eviction']).toBeUndefined();
});
