import { expect, test } from 'bun:test';
import { createImage } from '../../services/images/storage/create-image';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { createTestDatabase } from './create-test-database';
import { seedImageAlias } from './seed-image-alias';
import { seedRemovedImageAliases } from './seed-removed-image-aliases';

test('it removes every alias and keeps the name', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'base' }));

  seedImageAlias(ctx, 'agent', image);
  seedRemovedImageAliases(ctx);

  const aliases = await ctx.db.selectFrom('image_aliases').selectAll().execute();
  const names = await ctx.db.selectFrom('image_names').select('name').execute();

  expect({ aliases, names }).toStrictEqual({ aliases: [], names: [{ name: 'base' }] });
});
