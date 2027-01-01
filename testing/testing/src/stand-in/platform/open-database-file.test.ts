import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openHostDatabase } from '@impz/daemon/host/impd/open-host-database';
import { createImage, listImages } from '@impz/daemon/host/services/images/storage/create-image';
import { buildMockNewImage } from '@impz/daemon/test-utils/imps/build-mock-new-image';
import { openDatabaseFile } from './open-database-file';

async function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'impz-open-database-file-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const path = join(directory, 'imp.sqlite');

  const source = await openHostDatabase(path, Date.now);

  return { path, source };
}

test('it opens the rows of a database file', async () => {
  const ctx = await setupTest();

  try {
    await createImage(ctx.source, buildMockNewImage({ name: 'ubuntu' }));
  } finally {
    await ctx.source.destroy();
  }

  const db = await openDatabaseFile(ctx.path, Date.now);

  onTestFinished(() => db.destroy());

  const images = await listImages(db);

  expect(images.map((image) => image.name)).toStrictEqual(['ubuntu']);
});

test('it leaves the file as it was when the copy changes', async () => {
  const ctx = await setupTest();

  await ctx.source.destroy();

  const before = readFileSync(ctx.path);

  const db = await openDatabaseFile(ctx.path, Date.now);

  await createImage(db, buildMockNewImage({ name: 'debian' }));

  await db.destroy();

  expect(readFileSync(ctx.path)).toStrictEqual(before);
});
