import { expect, test } from 'bun:test';
import { createImage } from '../../platform/db/create-image';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { createTestDatabase } from './create-test-database';
import { seedImageAlias } from './seed-image-alias';

test('it points the alias at the image', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  seedImageAlias(ctx, 'agent', image);

  const rows = await ctx.db
    .selectFrom('artifact_tags')
    .selectAll()
    .where('alias_of', 'is not', null)
    .execute();

  expect(rows).toStrictEqual([
    {
      scope: 'images',
      name: 'agent',
      artifact_id: image.id,
      alias_of: image.name,
      ref: null,
      created_at: 1,
    },
  ]);
});
