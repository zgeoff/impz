import { expect, test } from 'bun:test';
import { createImage, listImageUses } from '../../platform/db/create-image';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { createTestDatabase } from './create-test-database';
import { seedImageLastUsed } from './seed-image-last-used';

test('it sets the last use of the named image only', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'one', digest: 'sha256:1' }), 5);
  await createImage(ctx.db, buildMockNewImage({ name: 'two', digest: 'sha256:2' }), 5);
  await seedImageLastUsed(ctx, { name: 'one', atMs: 1 });

  const uses = await listImageUses(ctx.db);

  expect(uses.map((use) => [use.name, use.lastUsedAt])).toStrictEqual([
    ['one', 1],
    ['two', 5],
  ]);
});

test('it sets the last use of every image when no name is given', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'one', digest: 'sha256:1' }), 5);
  await createImage(ctx.db, buildMockNewImage({ name: 'two', digest: 'sha256:2' }), 5);
  await seedImageLastUsed(ctx, { atMs: 0 });

  const uses = await listImageUses(ctx.db);

  expect(uses.map((use) => use.lastUsedAt)).toStrictEqual([0, 0]);
});
