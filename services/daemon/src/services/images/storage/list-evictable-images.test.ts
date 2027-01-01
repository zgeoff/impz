import { expect, test } from 'bun:test';
import { writeArtifactHold } from '../../../core/files/artifacts/write-artifact-hold';
import { buildImageStorage } from '../../../impd/build-image-storage';
import { buildMockNewImage } from '../../../test-utils/imps/build-mock-new-image';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { seedImageLastUsed } from '../../../test-utils/platform/seed-image-last-used';
import { updateImageAlias } from '../update-image-alias';
import { updateImagePin } from '../update-image-pin';
import { createImage } from './create-image';
import { listEvictableImages } from './list-evictable-images';

test('it lists an image that nothing holds, with every name it has', async () => {
  const ctx = await createTestDatabase();

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'web', digest: 'sha256:1111', sizeBytes: 5 }),
  );

  await createImage(ctx.db, buildMockNewImage({ name: 'web-copy', digest: 'sha256:1111' }));
  await seedImageLastUsed(ctx, { atMs: 1000 });

  const images = await listEvictableImages(ctx.db);

  expect(images).toStrictEqual([
    { id: expect.toBeString(), names: ['web', 'web-copy'], sizeBytes: 5, lastUsedAt: 1000 },
  ]);
});

test('it leaves out a pinned image', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'web', digest: 'sha256:1111' }));
  await updateImagePin(buildImageStorage(ctx.db), 'web', { isPinned: true, subject: 'cli:owner' });

  const images = await listEvictableImages(ctx.db);

  expect(images).toStrictEqual([]);
});

test.each([
  { holder: 'pin:owner', label: 'reserved' },
  { holder: 'backup:archive', label: 'reserved' },
  { holder: 'backup:run' },
  { holder: 'templates:pending' },
  { holder: 'set:move/ticket-1' },
  { holder: 'set:move-receive/ticket-1' },
  { holder: 'files-open:reader-1' },
])('it leaves out an image that has a name and the hold %p', async (hold) => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'web' }));

  await ctx.db.transaction().execute((trx) => writeArtifactHold(trx, image.id, hold));

  const images = await listEvictableImages(ctx.db);

  expect(images).toStrictEqual([]);
});

test('it leaves out an image that a labelled hold of another holder keeps', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'web' }));

  await ctx.db
    .transaction()
    .execute((trx) => writeArtifactHold(trx, image.id, { holder: 'boot', label: 'base' }));

  const images = await listEvictableImages(ctx.db);

  expect(images).toStrictEqual([]);
});

test('it leaves out an image that an alias points at', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'web', digest: 'sha256:1111' }));
  await updateImageAlias(buildImageStorage(ctx.db), 'agent', 'web', {});

  const images = await listEvictableImages(ctx.db);

  expect(images).toStrictEqual([]);
});

test('it leaves out a template', async () => {
  const ctx = await createTestDatabase();

  await createImage(
    ctx.db,
    buildMockNewImage({
      name: 'tools',
      digest: 'sha256:2222',
      source: 'imp',
      sourceImpID: 'imp-1',
    }),
  );

  const images = await listEvictableImages(ctx.db);

  expect(images).toStrictEqual([]);
});

test('it leaves out an image that an imp holds', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'web' }));

  await runSql(ctx.db, 'INSERT INTO file_holds (artifact_id, holder) VALUES (?, ?)', [
    image.id,
    'imp:dev',
  ]);

  const images = await listEvictableImages(ctx.db);

  expect(images).toStrictEqual([]);
});

test('it lists one image alone when it is unused since the time it was picked', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'web' }));

  await createImage(ctx.db, buildMockNewImage({ name: 'other', digest: 'sha256:2222' }));
  await seedImageLastUsed(ctx, { atMs: 1000 });

  const images = await listEvictableImages(ctx.db, { id: image.id, lastUsedAt: 1000 });

  expect(images).toStrictEqual([
    { id: image.id, names: ['web'], sizeBytes: image.sizeBytes, lastUsedAt: 1000 },
  ]);
});

test('it lists nothing for an image used since the time it was picked', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'web' }));

  await seedImageLastUsed(ctx, { atMs: 2000 });

  const images = await listEvictableImages(ctx.db, { id: image.id, lastUsedAt: 1000 });

  expect(images).toStrictEqual([]);
});
