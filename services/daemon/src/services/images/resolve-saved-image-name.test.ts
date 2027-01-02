import { expect, test } from 'bun:test';
import { buildImageStore } from '../../impd/build-image-store';
import { createImage } from '../../impd/images/create-image';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { seedImageAlias } from '../../test-utils/platform/seed-image-alias';
import { buildMockNewImage } from '../../test-utils/services/build-mock-new-image';
import { buildDigestTag } from '../../vm/storage/build-digest-tag';
import { resolveSavedImageName } from './resolve-saved-image-name';

async function setupTest() {
  const database = await createTestDatabase();

  const store = buildImageStore(database.db);

  return {
    db: database.db,
    resolveName: (image: Parameters<typeof resolveSavedImageName>[1]) =>
      resolveSavedImageName(store, image, buildDigestTag),
  };
}

test('it keeps the name of an image this host has no image by', async () => {
  const ctx = await setupTest();

  const name = await ctx.resolveName({
    name: 'web',
    digest: `sha256:${'a1'.repeat(32)}`,
  });

  expect(name).toStrictEqual({ name: 'web', isHere: false });
});

test('it finds the image that has the name and the digest', async () => {
  const ctx = await setupTest();

  const digest = `sha256:${'a1'.repeat(32)}`;

  await createImage(ctx.db, buildMockNewImage({ name: 'web', digest }));

  const name = await ctx.resolveName({ name: 'web', digest });

  expect(name).toStrictEqual({ name: 'web', isHere: true });
});

test('it tags the name with the digest when another image has the name', async () => {
  const ctx = await setupTest();

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'web', digest: `sha256:${'b2'.repeat(32)}` }),
  );

  const name = await ctx.resolveName({
    name: 'web',
    digest: `sha256:${'a1'.repeat(32)}`,
  });

  expect(name).toStrictEqual({ name: 'web-a1a1a1a1', isHere: false });
});

test('it finds the tagged name that an earlier restore gave', async () => {
  const ctx = await setupTest();

  const digest = `sha256:${'a1'.repeat(32)}`;

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'web', digest: `sha256:${'b2'.repeat(32)}` }),
  );

  await createImage(ctx.db, buildMockNewImage({ name: 'web-a1a1a1a1', digest }));

  const name = await ctx.resolveName({ name: 'web', digest });

  expect(name).toStrictEqual({ name: 'web-a1a1a1a1', isHere: true });
});

test('it cuts a long name before it adds the digest tag', async () => {
  const ctx = await setupTest();

  await createImage(
    ctx.db,
    buildMockNewImage({
      name: 'a-name-as-long-as-one-can-be-no',
      digest: `sha256:${'b2'.repeat(32)}`,
    }),
  );

  const name = await ctx.resolveName({
    name: 'a-name-as-long-as-one-can-be-no',
    digest: `sha256:${'c3'.repeat(32)}`,
  });

  expect(name).toStrictEqual({ name: 'a-name-as-long-as-one--c3c3c3c3', isHere: false });
});

test('it refuses an image whose name and tagged name other images have', async () => {
  const ctx = await setupTest();

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'web', digest: `sha256:${'b2'.repeat(32)}` }),
  );

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'web-a1a1a1a1', digest: `sha256:${'d4'.repeat(32)}` }),
  );

  await expect(
    ctx.resolveName({ name: 'web', digest: `sha256:${'a1'.repeat(32)}` }),
  ).resolves.toMatchObject({
    code: 'CONFLICT',
    message:
      'images web and web-a1a1a1a1 both exist, or an alias holds one of them; remove one to import this image',
  });
});

test('it tags the name with the digest when an alias has the name', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  seedImageAlias(ctx, 'web', image);

  const name = await ctx.resolveName({
    name: 'web',
    digest: `sha256:${'a1'.repeat(32)}`,
  });

  expect(name).toStrictEqual({ name: 'web-a1a1a1a1', isHere: false });
});

test('it refuses an image whose tagged name an alias has', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'web' }));

  seedImageAlias(ctx, 'web-a1a1a1a1', image);

  await expect(
    ctx.resolveName({ name: 'web', digest: `sha256:${'a1'.repeat(32)}` }),
  ).resolves.toMatchObject({ code: 'CONFLICT' });
});

test('it names an image that had lost its name by its digest', async () => {
  const ctx = await setupTest();

  const name = await ctx.resolveName({
    name: '01a2b3c4-0000-7000-8000-000000000000',
    digest: `sha256:${'a1'.repeat(32)}`,
  });

  expect(name).toStrictEqual({ name: 'image-a1a1a1a1', isHere: false });
});
