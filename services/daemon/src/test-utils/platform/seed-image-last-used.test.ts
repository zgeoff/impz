import { expect, test } from 'bun:test';
import { createImage, listImages } from '../../services/images/storage/create-image';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { createTestDatabase } from './create-test-database';
import { seedImageLastUsed } from './seed-image-last-used';

async function setupTest() {
  const ctx = await createTestDatabase();

  const readLastUsed = async () => {
    const rows = await ctx.db
      .selectFrom('image_file_metadata')
      .innerJoin('file_holds', 'file_holds.artifact_id', 'image_file_metadata.files_id')
      .select(['file_holds.label', 'image_file_metadata.last_used_at'])
      .orderBy('file_holds.label')
      .execute();

    return rows.map((row) => [row.label, row.last_used_at]);
  };

  return { ...ctx, readLastUsed };
}

test('it sets the last use of the named image only', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'one', digest: 'sha256:1' }), 5);
  await createImage(ctx.db, buildMockNewImage({ name: 'two', digest: 'sha256:2' }), 5);
  await seedImageLastUsed(ctx, { name: 'one', atMs: 1 });

  const lastUsed = await ctx.readLastUsed();
  const images = await listImages(ctx.db);

  expect(lastUsed).toStrictEqual([
    ['one', 1],
    ['two', 5],
  ]);

  expect(images).toHaveLength(2);
});

test('it sets the last use of every image when no name is given', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'one', digest: 'sha256:1' }), 5);
  await createImage(ctx.db, buildMockNewImage({ name: 'two', digest: 'sha256:2' }), 5);
  await seedImageLastUsed(ctx, { atMs: 0 });

  const lastUsed = await ctx.readLastUsed();

  expect(lastUsed).toStrictEqual([
    ['one', 0],
    ['two', 0],
  ]);
});
