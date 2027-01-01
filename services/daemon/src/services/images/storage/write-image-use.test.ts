import { expect, test } from 'bun:test';
import { withImpTransaction } from '../../../platform/db/with-imp-transaction';
import { buildMockNewImage } from '../../../test-utils/imps/build-mock-new-image';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { seedImageLastUsed } from '../../../test-utils/platform/seed-image-last-used';
import { createImage, readImageArtifact } from './create-image';
import { writeImageName } from './write-image-name';
import { writeImageUse } from './write-image-use';

test('it records the time as the use of an image that still has its name', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'web' }));

  await seedImageLastUsed(ctx, { atMs: 1000 });

  const isNamed = await withImpTransaction(ctx.db, (trx) => writeImageUse(trx, image, 5000));
  const artifact = await readImageArtifact(ctx.db, image.id);

  expect({ isNamed, lastUsedAt: artifact?.lastUsedAt }).toStrictEqual({
    isNamed: true,
    lastUsedAt: new Date(5000),
  });
});

test('it returns false and records no use once the name of the image belongs to other files', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'web', digest: 'sha256:1' }));
  const newer = await createImage(ctx.db, buildMockNewImage({ name: 'other', digest: 'sha256:2' }));

  await withImpTransaction(ctx.db, (trx) =>
    writeImageName(trx, newer.id, 'web', { ref: null, atMs: 20 }),
  );

  await seedImageLastUsed(ctx, { atMs: 1000 });

  const isNamed = await withImpTransaction(ctx.db, (trx) => writeImageUse(trx, image, 5000));
  const unnamed = await readImageArtifact(ctx.db, image.id);
  const named = await readImageArtifact(ctx.db, newer.id);

  expect({
    isNamed,
    unnamedUsedAt: unnamed?.lastUsedAt,
    namedUsedAt: named?.lastUsedAt,
  }).toStrictEqual({
    isNamed: false,
    unnamedUsedAt: new Date(1000),
    namedUsedAt: new Date(1000),
  });
});
