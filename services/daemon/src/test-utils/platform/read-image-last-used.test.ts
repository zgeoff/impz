import { expect, test } from 'bun:test';
import { createImage } from '../../services/images/storage/create-image';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { createTestDatabase } from './create-test-database';
import { readImageLastUsed } from './read-image-last-used';

test('it reads when the image of that name was last used', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'base' }), 5);

  const lastUsedAt = await readImageLastUsed(ctx.db, 'base');

  expect(lastUsedAt).toStrictEqual(new Date(5));
});

test('it reads nothing for a name no image has', async () => {
  const ctx = await createTestDatabase();
  const lastUsedAt = await readImageLastUsed(ctx.db, 'base');

  expect(lastUsedAt).toBeUndefined();
});
