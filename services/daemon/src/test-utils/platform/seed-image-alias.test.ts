import { expect, test } from 'bun:test';
import { createImage } from '../../services/images/storage/create-image';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { createTestDatabase } from './create-test-database';
import { seedImageAlias } from './seed-image-alias';

test('it points the alias at the image', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  seedImageAlias(ctx, 'agent', image);

  const rows = await ctx.db.selectFrom('image_aliases').selectAll().execute();

  expect(rows).toStrictEqual([{ alias: 'agent', name: image.name }]);
});
