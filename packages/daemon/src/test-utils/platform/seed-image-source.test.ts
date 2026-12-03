import { expect, test } from 'bun:test';
import { createImage, readImageByName } from '../../platform/db/create-image';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { createTestDatabase } from './create-test-database';
import { seedImageSource } from './seed-image-source';

test('it gives the named image the source and the imp that made it', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'one' }));
  await seedImageSource(ctx, { name: 'one', source: 'imp', sourceImp: 'golden' });

  const image = await readImageByName(ctx.db, 'one');

  expect(image).toMatchObject({ source: 'imp', sourceImp: 'golden' });
});
