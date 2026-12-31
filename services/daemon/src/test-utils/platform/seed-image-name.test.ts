import { expect, test } from 'bun:test';
import { createImage, listImages } from '../../services/images/storage/create-image';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { createTestDatabase } from './create-test-database';
import { seedImageName } from './seed-image-name';

test('it renames the named image only', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'one', digest: 'sha256:1' }));
  await createImage(ctx.db, buildMockNewImage({ name: 'two', digest: 'sha256:2' }));
  await seedImageName(ctx, { from: 'one', to: 'renamed' });

  const images = await listImages(ctx.db);

  expect(images.map((image) => image.name)).toIncludeSameMembers(['renamed', 'two']);
});

test('it renames the only image when no name is given', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'one' }));
  await seedImageName(ctx, { to: 'renamed' });

  const images = await listImages(ctx.db);

  expect(images.map((image) => image.name)).toStrictEqual(['renamed']);
});
