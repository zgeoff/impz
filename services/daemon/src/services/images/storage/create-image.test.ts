import { expect, test } from 'bun:test';
import { createFakeClock } from '@zgeoff/testing/clock';
import { writeArtifactHold } from '../../../core/files/artifacts/write-artifact-hold';
import { readHostGuestArch } from '../../../platform/arch/read-host-guest-arch';
import { buildMockNewImage } from '../../../test-utils/imps/build-mock-new-image';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { seedImageAlias } from '../../../test-utils/platform/seed-image-alias';
import { seedImageContent } from '../../../test-utils/platform/seed-image-content';
import { seedImageLastUsed } from '../../../test-utils/platform/seed-image-last-used';
import { seedImageUnnamed } from '../../../test-utils/platform/seed-image-unnamed';
import {
  createImage,
  listImages,
  readImageArtifact,
  readImageArtifactByDigest,
  readImageByDigest,
  readImageByName,
  updateImageUse,
} from './create-image';

async function setupTest() {
  const clock = createFakeClock();

  const database = await createTestDatabase(clock.now);

  return { ...database, clock };
}

test('#createImage returns the stored image, a docker image by default', async () => {
  const ctx = await createTestDatabase();

  const image = await createImage(
    ctx.db,
    buildMockNewImage({
      name: 'dev',
      ref: 'imp/hello:latest',
      digest: 'sha256:1111',
      sizeBytes: 2048,
    }),
  );

  expect(image).toStrictEqual({
    id: expect.toBeString(),
    name: 'dev',
    ref: 'imp/hello:latest',
    digest: 'sha256:1111',
    receivedDigest: null,
    source: 'oci',
    sourceImpID: null,
    sizeBytes: 2048,
    createdAt: expect.toBeValidDate(),
    arch: readHostGuestArch(),
    isPinned: false,
    storageKey: 'sha256:1111',
  });
});

test('#createImage keeps the source imp of a template', async () => {
  const ctx = await createTestDatabase();

  const image = await createImage(
    ctx.db,
    buildMockNewImage({ source: 'imp', sourceImpID: 'imp-1' }),
  );

  expect(image).toMatchObject({ source: 'imp', sourceImpID: 'imp-1' });
});

test('#createImage rejects a duplicate image name', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'dev', digest: 'sha256:1111' }));

  await expect(
    createImage(ctx.db, buildMockNewImage({ name: 'dev', digest: 'sha256:2222' })),
  ).rejects.toMatchObject({ code: 'CONFLICT' });
});

test('#createImage stores the architecture an image was built for', async () => {
  const ctx = await createTestDatabase();

  const host = readHostGuestArch();
  const other = host === 'x86_64' ? 'arm64' : 'x86_64';

  const image = await createImage(ctx.db, buildMockNewImage({ arch: other }));

  expect(image.arch).toBe(other);
});

test('#createImage gives a second name for a digest to the artifact that holds it', async () => {
  const ctx = await createTestDatabase();

  const first = await createImage(
    ctx.db,
    buildMockNewImage({ name: 'one', digest: 'sha256:1111' }),
  );

  const second = await createImage(
    ctx.db,
    buildMockNewImage({ name: 'two', digest: 'sha256:1111' }),
  );

  expect(second.id).toBe(first.id);
});

test('#createImage refuses a name an alias holds', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'base' }));

  seedImageAlias(ctx, 'agent', image);

  await expect(createImage(ctx.db, buildMockNewImage({ name: 'agent' }))).rejects.toMatchObject({
    code: 'CONFLICT',
  });
});

test('#readImageByName finds the image of that name', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'dev' }));
  const found = await readImageByName(ctx.db, 'dev');

  expect(found).toStrictEqual(image);
});

test('#readImageByName finds nothing for a name no image has', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'dev' }));

  const found = await readImageByName(ctx.db, 'other');

  expect(found).toBeUndefined();
});

test('#readImageByDigest finds the oldest image of that digest', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'newer', digest: 'sha256:1111' }), 20);

  const older = await createImage(
    ctx.db,
    buildMockNewImage({ name: 'older', digest: 'sha256:2222' }),
    10,
  );

  await seedImageContent(ctx, older.id, { digest: 'sha256:1111' });

  const found = await readImageByDigest(ctx.db, ['sha256:1111']);

  expect(found?.name).toBe('older');
});

test('#readImageByDigest finds an image by the digest this host recorded for its copy on another host', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'other', digest: 'sha256:2222' }));

  const pulled = await createImage(
    ctx.db,
    buildMockNewImage({ name: 'pulled', digest: 'sha256:1111' }),
  );

  await seedImageContent(ctx, pulled.id, { receivedDigest: 'sha256:3333' });

  const found = await readImageByDigest(ctx.db, ['sha256:9999', 'sha256:3333']);

  expect(found?.name).toBe('pulled');
});

test('#readImageByDigest finds nothing for a digest no image has', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ digest: 'sha256:1111' }));

  const found = await readImageByDigest(ctx.db, ['sha256:2222']);

  expect(found).toBeUndefined();
});

test('#readImageArtifactByDigest finds an artifact that has lost its last name', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ digest: 'sha256:1111' }));

  await seedImageUnnamed(ctx, { artifactId: image.id });

  const found = await readImageArtifactByDigest(ctx.db, ['sha256:1111']);

  expect(found?.id).toBe(image.id);
});

test('#listImages lists every image by name', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'b', digest: 'sha256:2222' }));
  await createImage(ctx.db, buildMockNewImage({ name: 'a', digest: 'sha256:1111' }));

  const images = await listImages(ctx.db);

  expect(images.map((image) => image.name)).toStrictEqual(['a', 'b']);
});

test('#listImages lists two names of one artifact as two images and leaves out an alias', async () => {
  const ctx = await createTestDatabase();
  const one = await createImage(ctx.db, buildMockNewImage({ name: 'one', digest: 'sha256:1111' }));

  await createImage(ctx.db, buildMockNewImage({ name: 'two', digest: 'sha256:1111' }));

  seedImageAlias(ctx, 'agent', one);

  const images = await listImages(ctx.db);

  expect(images.map((image) => image.name)).toStrictEqual(['one', 'two']);
});

test('#updateImageUse never moves a last use back', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'web-0a1b2c3' }));

  await updateImageUse(ctx.db, 'id', [image.id], Date.parse('2030-01-02T00:00:00Z'));
  await updateImageUse(ctx.db, 'id', [image.id], Date.parse('2030-01-01T00:00:00Z'));

  const artifact = await readImageArtifact(ctx.db, image.id);

  expect(artifact?.lastUsedAt.getTime()).toBe(Date.parse('2030-01-02T00:00:00Z'));
});

test('#updateImageUse records a use of an image named by its received digest', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ digest: 'sha256:1111' }));

  await seedImageContent(ctx, image.id, { receivedDigest: 'sha256:3333' });
  await seedImageLastUsed(ctx, { atMs: 0 });
  await updateImageUse(ctx.db, 'digest', ['sha256:3333'], Date.parse('2030-01-02T00:00:00Z'));

  const artifact = await readImageArtifact(ctx.db, image.id);

  expect(artifact?.lastUsedAt.getTime()).toBe(Date.parse('2030-01-02T00:00:00Z'));
});

test('#updateImageUse records a use of an image by name', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'web' }));

  await seedImageLastUsed(ctx, { atMs: 0 });
  await updateImageUse(ctx.db, 'name', ['web'], 50);

  const artifact = await readImageArtifact(ctx.db, image.id);

  expect(artifact?.lastUsedAt.getTime()).toBe(50);
});

test('#readImageByName reports an image with a labelled pin as pinned', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'kept' }));

  await ctx.db
    .transaction()
    .execute((trx) => writeArtifactHold(trx, image.id, { holder: 'pin:owner', label: 'reserved' }));

  const read = await readImageByName(ctx.db, 'kept');

  expect(read?.isPinned).toBeTrue();
});

test('#createImage stamps the time of the database clock when it is given none', async () => {
  const ctx = await setupTest();

  ctx.clock.advance(1_700_000_000_000);

  const image = await createImage(ctx.db, buildMockNewImage());

  expect(image.createdAt).toStrictEqual(new Date(1_700_000_000_000));
});
