import { expect, test } from 'bun:test';
import {
  createImage,
  listImages,
  readImageArtifact,
} from '../../services/images/storage/create-image';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { createTestDatabase } from './create-test-database';
import { seedImageTagsGone } from './seed-image-tags-gone';

test('it drops the name of each image and keeps its files', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'one' }));

  await seedImageTagsGone(ctx);

  const names = await listImages(ctx.db);
  const artifact = await readImageArtifact(ctx.db, image.id);

  expect({ names, isKept: artifact !== undefined }).toStrictEqual({ names: [], isKept: true });
});
