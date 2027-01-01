import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { buildFilesMissingError } from '../../impd/build-files-missing-error';
import { buildImageStore } from '../../impd/build-image-store';
import { buildImpdLog } from '../../impd/build-impd-log';
import { createImage } from '../../impd/images/create-image';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { seedImageUnnamed } from '../../test-utils/platform/seed-image-unnamed';
import { buildMockNewImage } from '../../test-utils/services/build-mock-new-image';
import { buildImagePaths } from '../../vm/storage/build-imp-paths';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';
import { createImageFileCheck } from './create-image-file-check';

async function setupTest() {
  const database = await createTestDatabase();
  const dataDir = await mkdtemp(join(tmpdir(), 'image-files-'));

  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

  const storage = createXfsBackend({ run: runCommand, now: Date.now, dataDir });
  const store = buildImageStore(database.db);

  return {
    db: database.db,
    dataDir,
    storage,
    store,
    check: createImageFileCheck({
      store,
      storage,
      log: buildImpdLog('image'),
      buildFilesMissingError,
    }),
  };
}

test('#requireImageFiles refuses an image whose disk is gone', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'web', digest: 'sha256:aa' }));

  await expect(ctx.check.requireImageFiles(image)).rejects.toMatchObject({
    code: 'FILES_MISSING',
    message:
      'the files of image web are missing from this host; make the image again under this name',
  });
});

test('#requireImageFiles accepts an image whose disk is here', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'web', digest: 'sha256:aa' }));

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'disk');

  await expect(ctx.check.requireImageFiles(image)).toResolve();
});

test('#listWarnings counts each image whose files are gone once, and names none', async () => {
  const ctx = await setupTest();
  const kept = await createImage(ctx.db, buildMockNewImage({ name: 'kept', digest: 'sha256:aa' }));

  await Bun.write(buildImagePaths(ctx.dataDir, kept.digest).rootfs, 'disk');

  await createImage(ctx.db, buildMockNewImage({ name: 'web', digest: 'sha256:bb' }));
  await createImage(ctx.db, buildMockNewImage({ name: 'web-copy', digest: 'sha256:bb' }));
  await createImage(ctx.db, buildMockNewImage({ name: 'old', digest: 'sha256:cc' }));

  await ctx.check.runFileCheck();

  expect(ctx.check.listWarnings()).toStrictEqual([
    {
      code: 'FILES_MISSING',
      message:
        'FILES_MISSING: the files of 2 images are missing; `impz info` shows which to make again or remove',
    },
  ]);
});

test('#listWarnings gives nothing once the files are back', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'web', digest: 'sha256:aa' }));

  await ctx.check.runFileCheck();
  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'disk');
  await ctx.check.runFileCheck();

  expect(ctx.check.listWarnings()).toStrictEqual([]);
});

test('#runFileCheck leaves out an image that is removed while it reads the files', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'web', digest: 'sha256:aa' }));

  const check = createImageFileCheck({
    store: ctx.store,
    log: buildImpdLog('image'),
    buildFilesMissingError,
    storage: {
      ...ctx.storage,
      readPartState: async (key, part) => {
        await seedImageUnnamed(ctx, { artifactId: image.id });

        return ctx.storage.readPartState(key, part);
      },
    },
  });

  await check.runFileCheck();

  expect(check.listWarnings()).toStrictEqual([]);
});

test('#runFileCheck logs the names of an image once while its files stay gone', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'web', digest: 'sha256:aa' }));

  const lines = captureImpdLogs();

  await ctx.check.runFileCheck();
  await ctx.check.runFileCheck();

  expect(lines).toStrictEqual([
    `WARNING impd.image the files of image web are missing: ${image.id}`,
  ]);
});
