import { expect, test } from 'bun:test';
import { createImage, readImageByName } from '../../services/images/storage/create-image';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { createTestDatabase } from './create-test-database';
import { seedImageContent } from './seed-image-content';

test('it gives the image the digests, ref, size and architecture it is given', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'base', arch: 'x86_64' }));

  await seedImageContent(ctx, image.id, {
    ref: 'imp/base:v2',
    digest: 'sha256:2222',
    receivedDigest: 'sha256:3333',
    sizeBytes: 7,
    arch: 'arm64',
  });

  const changed = await readImageByName(ctx.db, 'base');

  expect(changed).toMatchObject({
    ref: 'imp/base:v2',
    digest: 'sha256:2222',
    receivedDigest: 'sha256:3333',
    sizeBytes: 7,
    arch: 'arm64',
  });
});

test('it keeps what it is not given', async () => {
  const ctx = await createTestDatabase();

  const image = await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', ref: 'imp/base:v1', digest: 'sha256:1111', sizeBytes: 3 }),
  );

  await seedImageContent(ctx, image.id, { digest: 'sha256:2222' });

  const changed = await readImageByName(ctx.db, 'base');

  expect(changed).toMatchObject({ ref: 'imp/base:v1', digest: 'sha256:2222', sizeBytes: 3 });
});
