import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createImage, listImages } from '@impz/daemon/host/services/images/storage/create-image';
import { buildMockNewImage } from '@impz/daemon/test-utils/imps/build-mock-new-image';
import { openSharedDatabase } from './open-shared-database';

async function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'shared-store-'));

  onTestFinished(() => {
    rmSync(directory, { force: true, recursive: true });
  });

  const path = join(directory, 'shared.sqlite');

  const writer = await openSharedDatabase(path);

  onTestFinished(() => writer.destroy());

  const reader = await openSharedDatabase(path, () => 1234);

  onTestFinished(() => reader.destroy());

  return { reader, writer };
}

test('it shows a committed image to another open connection', async () => {
  const ctx = await setupTest();

  await createImage(ctx.writer, buildMockNewImage({ name: 'sunstone' }));

  const images = await listImages(ctx.reader);

  expect(images.map((image) => image.name)).toStrictEqual(['sunstone']);
});

test('it uses the supplied clock for the database event log', async () => {
  const ctx = await setupTest();

  expect(ctx.reader.log.now()).toBe(1234);
});
