import { expect, test } from 'bun:test';
import { createImage, readImageByName } from '../../../platform/db/create-image';
import { writeArtifactHold } from '../../../platform/db/write-artifact-hold';
import { buildMockNewImage } from '../../../test-utils/imps/build-mock-new-image';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { seedImageLastUsed } from '../../../test-utils/platform/seed-image-last-used';
import {
  listEvictableImages,
  readEvictableImage,
  updateHeldImageUse,
} from './list-evictable-images';
import { updateImageAlias } from './update-image-alias';
import { updateImagePin } from './update-image-pin';

test('#listEvictableImages lists an image that nothing holds, with every name it has', async () => {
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

test('#listEvictableImages leaves out a pinned image', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'web', digest: 'sha256:1111' }));
  await updateImagePin(ctx.db, 'web', { isPinned: true, subject: 'cli:owner' });

  const images = await listEvictableImages(ctx.db);

  expect(images).toStrictEqual([]);
});

test.each(['pin:owner', 'backups:archive'])(
  '#listEvictableImages leaves out an image with a labelled hold from %s',
  async (holder) => {
    const ctx = await createTestDatabase();
    const image = await createImage(ctx.db, buildMockNewImage({ name: 'web' }));

    await ctx.db
      .transaction()
      .execute((trx) => writeArtifactHold(trx, image.id, { holder, label: 'reserved' }));

    const images = await listEvictableImages(ctx.db);

    expect(images).toStrictEqual([]);
  },
);

test('#listEvictableImages keeps a legacy tag outside the image scope eligible for eviction', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'web' }));

  await ctx.db
    .transaction()
    .execute((trx) => writeArtifactHold(trx, image.id, { holder: 'boot', label: 'base' }));

  const images = await listEvictableImages(ctx.db);

  expect(images.map((candidate) => candidate.id)).toStrictEqual([image.id]);
});

test('#listEvictableImages leaves out an image that an alias points at', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'web', digest: 'sha256:1111' }));
  await updateImageAlias(ctx.db, 'agent', 'web', {});

  const images = await listEvictableImages(ctx.db);

  expect(images).toStrictEqual([]);
});

test('#listEvictableImages leaves out a template', async () => {
  const ctx = await createTestDatabase();

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'tools', digest: 'sha256:2222', source: 'imp', sourceImp: 'dev' }),
  );

  const images = await listEvictableImages(ctx.db);

  expect(images).toStrictEqual([]);
});

test('#listEvictableImages leaves out an image that an imp holds', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'web' }));

  await runSql(ctx.db, 'INSERT INTO artifact_holders (artifact_id, holder) VALUES (?, ?)', [
    image.id,
    'imp:dev',
  ]);

  const images = await listEvictableImages(ctx.db);

  expect(images).toStrictEqual([]);
});

test('#readEvictableImage reads the image when it is unused since the time it was picked', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'web' }));

  await seedImageLastUsed(ctx, { atMs: 1000 });

  const read = await readEvictableImage(ctx.db, image.id, 1000);

  expect(read).toStrictEqual({
    id: image.id,
    names: ['web'],
    sizeBytes: image.sizeBytes,
    lastUsedAt: 1000,
  });
});

test('#readEvictableImage reads nothing for an image used since the time it was picked', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'web' }));

  await seedImageLastUsed(ctx, { atMs: 2000 });

  const read = await readEvictableImage(ctx.db, image.id, 1000);

  expect(read).toBeUndefined();
});

test('#updateHeldImageUse records the time as the use of an image that an imp holds', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'web' }));

  await seedImageLastUsed(ctx, { atMs: 1000 });

  await runSql(ctx.db, 'INSERT INTO artifact_holders (artifact_id, holder) VALUES (?, ?)', [
    image.id,
    'imp:dev',
  ]);

  await updateHeldImageUse(ctx.db, 5000);

  const artifact = await ctx.db
    .selectFrom('artifacts')
    .select('last_used_at')
    .where('id', '=', image.id)
    .executeTakeFirstOrThrow();

  expect(artifact.last_used_at).toBe(5000);
});

test('#updateHeldImageUse leaves the use of an image that no imp holds', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'web' }));
  await seedImageLastUsed(ctx, { atMs: 1000 });
  await updateHeldImageUse(ctx.db, 5000);

  const image = await readImageByName(ctx.db, 'web');

  const artifact = await ctx.db
    .selectFrom('artifacts')
    .select('last_used_at')
    .where('id', '=', image?.id ?? '')
    .executeTakeFirstOrThrow();

  expect(artifact.last_used_at).toBe(1000);
});
