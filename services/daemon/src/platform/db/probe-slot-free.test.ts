import { expect, test } from 'bun:test';
import { createImage } from '../../services/images/storage/create-image';
import { buildMockNewImage } from '../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { createImp } from './list-imps';
import { probeSlotFree } from './probe-slot-free';

test('#probeSlotFree reports a slot an imp holds as taken', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, slot: 3 }),
  );

  const isFree = await probeSlotFree(ctx.db, 3, Date.now());

  expect(isFree).toBeFalse();
});

test('#probeSlotFree reports a slot no imp or ticket holds as free', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, slot: 3 }),
  );

  const isFree = await probeSlotFree(ctx.db, 2, Date.now());

  expect(isFree).toBeTrue();
});
