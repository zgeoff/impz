import { expect, test } from 'bun:test';
import {
  createImage,
  listImages,
  readImageArtifact,
} from '../../services/images/storage/create-image';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { createTestDatabase } from './create-test-database';
import { seedImageUnnamed } from './seed-image-unnamed';

test('it drops the names of the artifact and keeps the artifact', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'one' }));

  await seedImageUnnamed(ctx, { artifactId: image.id });

  const names = await listImages(ctx.db);
  const artifact = await readImageArtifact(ctx.db, image.id);

  expect({ names, isKept: artifact !== undefined }).toStrictEqual({ names: [], isKept: true });
});
