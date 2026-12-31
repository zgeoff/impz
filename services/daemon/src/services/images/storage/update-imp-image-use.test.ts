import { expect, test } from 'bun:test';
import { createImage, readImageArtifact } from '../../../platform/db/create-image';
import { createImp } from '../../../platform/db/list-imps';
import { buildMockNewImage } from '../../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../../test-utils/imps/build-mock-new-imp';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { seedImageLastUsed } from '../../../test-utils/platform/seed-image-last-used';
import { updateImpImageUse } from './update-imp-image-use';

test('it records the time as the use of an image that an imp names', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'web' }));

  await createImp(ctx.db, buildMockNewImp({ imageName: 'web' }));
  await seedImageLastUsed(ctx, { atMs: 1000 });
  await updateImpImageUse(ctx.db, 5000);

  const artifact = await readImageArtifact(ctx.db, image.id);

  expect(artifact?.lastUsedAt).toStrictEqual(new Date(5000));
});

test('it leaves the use of an image that no imp names', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'web' }));

  await createImp(ctx.db, buildMockNewImp({ imageName: 'other', imageArtifactId: image.id }));
  await seedImageLastUsed(ctx, { atMs: 1000 });
  await updateImpImageUse(ctx.db, 5000);

  const artifact = await readImageArtifact(ctx.db, image.id);

  expect(artifact?.lastUsedAt).toStrictEqual(new Date(1000));
});
