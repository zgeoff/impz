import { expect, test } from 'bun:test';
import { pick } from '@zgeoff/std';
import { buildMockNewImage } from '../../test-utils/imps/build-mock-new-image';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { seedImageAlias } from '../../test-utils/platform/seed-image-alias';
import { createImage, listImages } from './create-image';
import { withImpTransaction } from './with-imp-transaction';
import { writeImageName } from './write-image-name';

test('it moves a name to other files, and keeps when it was first written', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'web', digest: 'sha256:1' }), 10);

  const newer = await createImage(
    ctx.db,
    buildMockNewImage({ name: 'other', digest: 'sha256:2' }),
    20,
  );

  await withImpTransaction(ctx.db, (trx) =>
    writeImageName(trx, newer.id, 'web', { ref: 'oci/web:v2', atMs: 30 }),
  );

  const images = await listImages(ctx.db);

  expect(images.map((row) => pick(row, ['name', 'id', 'ref', 'createdAt']))).toStrictEqual([
    { name: 'other', id: newer.id, ref: newer.ref, createdAt: new Date(20) },
    { name: 'web', id: newer.id, ref: 'oci/web:v2', createdAt: new Date(10) },
  ]);
});

test('it leaves the aliases of a name it moves', async () => {
  const ctx = await createTestDatabase();
  const older = await createImage(ctx.db, buildMockNewImage({ name: 'web', digest: 'sha256:1' }));
  const newer = await createImage(ctx.db, buildMockNewImage({ name: 'other', digest: 'sha256:2' }));

  seedImageAlias(ctx, 'stable', older);

  await withImpTransaction(ctx.db, (trx) =>
    writeImageName(trx, newer.id, 'web', { ref: 'oci/web:v2', atMs: 30 }),
  );

  const aliases = await ctx.db.selectFrom('image_aliases').selectAll().execute();

  expect(aliases).toStrictEqual([{ alias: 'stable', name: 'web' }]);
});

test('it gives a new name the ref of the files when it is given none', async () => {
  const ctx = await createTestDatabase();

  const image = await createImage(
    ctx.db,
    buildMockNewImage({ name: 'web', ref: 'oci/web:v1', digest: 'sha256:1' }),
  );

  await withImpTransaction(ctx.db, (trx) =>
    writeImageName(trx, image.id, 'web-again', { ref: null, atMs: 30 }),
  );

  const images = await listImages(ctx.db);

  expect(images.map((row) => pick(row, ['name', 'ref']))).toStrictEqual([
    { name: 'web', ref: 'oci/web:v1' },
    { name: 'web-again', ref: 'oci/web:v1' },
  ]);
});
