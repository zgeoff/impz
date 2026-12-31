import { expect, test } from 'bun:test';
import { createImage, readImageArtifact } from '../../../platform/db/create-image';
import { buildMockNewImage } from '../../../test-utils/imps/build-mock-new-image';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { seedImageLastUsed } from '../../../test-utils/platform/seed-image-last-used';
import { updateHeldImageUse } from './update-held-image-use';

test('it records the time as the use of an image that an imp holds', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'web' }));

  await seedImageLastUsed(ctx, { atMs: 1000 });

  await runSql(ctx.db, 'INSERT INTO artifact_holders (artifact_id, holder) VALUES (?, ?)', [
    image.id,
    'imp:dev',
  ]);

  await updateHeldImageUse(ctx.db, 5000);

  const artifact = await readImageArtifact(ctx.db, image.id);

  expect(artifact?.lastUsedAt).toStrictEqual(new Date(5000));
});

test('it leaves the use of an image that no imp holds', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'web' }));

  await seedImageLastUsed(ctx, { atMs: 1000 });
  await updateHeldImageUse(ctx.db, 5000);

  const artifact = await readImageArtifact(ctx.db, image.id);

  expect(artifact?.lastUsedAt).toStrictEqual(new Date(1000));
});
