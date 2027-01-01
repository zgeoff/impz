import { expect, test } from 'bun:test';
import {
  createImage,
  listImages,
  readImageArtifact,
} from '../../services/images/storage/create-image';
import { buildMockNewImage } from '../../test-utils/imps/build-mock-new-image';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { removeImageName } from './remove-image-name';
import { withImpTransaction } from './with-imp-transaction';

test('it removes the name, and keeps the files and their other names', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'web', digest: 'sha256:1' }));

  await createImage(ctx.db, buildMockNewImage({ name: 'web-again', digest: 'sha256:1' }));
  await withImpTransaction(ctx.db, (trx) => removeImageName(trx, image.id, 'web'));

  const images = await listImages(ctx.db);
  const files = await readImageArtifact(ctx.db, image.id);

  expect({ names: images.map((row) => row.name), files: files?.id }).toStrictEqual({
    names: ['web-again'],
    files: image.id,
  });
});

test('it leaves a name that other files have', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'web', digest: 'sha256:1' }));

  const other = await createImage(ctx.db, buildMockNewImage({ name: 'other', digest: 'sha256:2' }));

  await withImpTransaction(ctx.db, (trx) => removeImageName(trx, other.id, 'web'));

  const images = await listImages(ctx.db);

  expect(images.map((row) => row.name)).toStrictEqual(['other', 'web']);
});
