import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createImage, listImages } from '@impz/daemon/host/platform/db/create-image';
import { openDatabase } from '@impz/daemon/host/platform/db/open-database';
import { MIGRATIONS } from '@impz/daemon/host/platform/db/run-migrations';
import { buildMockNewImage } from '@impz/daemon/test-utils/imps/build-mock-new-image';
import { createMigratedDatabaseFile } from '@impz/daemon/test-utils/platform/create-migrated-database-file';
import { openDatabaseFile } from './open-database-file';

async function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'impz-open-database-file-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const path = join(directory, 'imp.sqlite');

  await createMigratedDatabaseFile(path, Object.keys(MIGRATIONS).toSorted().at(-1) ?? '');

  const source = await openDatabase(path, Date.now);

  await createImage(source, buildMockNewImage({ name: 'ubuntu' }));

  await source.destroy();

  return { path };
}

test('it opens the rows of a database file', async () => {
  const ctx = await setupTest();
  const db = await openDatabaseFile(ctx.path, Date.now);

  onTestFinished(() => db.destroy());

  const images = await listImages(db);

  expect(images.map((image) => image.name)).toStrictEqual(['ubuntu']);
});

test('it leaves the file as it was when the copy changes', async () => {
  const ctx = await setupTest();

  const before = readFileSync(ctx.path);

  const db = await openDatabaseFile(ctx.path, Date.now);

  await createImage(db, buildMockNewImage({ name: 'debian' }));

  await db.destroy();

  expect(readFileSync(ctx.path).equals(before)).toBeTrue();
});
