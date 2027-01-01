import { expect, test } from 'bun:test';
import { toTagged } from '@zgeoff/std';
import type { ImpID } from '../../../core/tables/types';
import { createImage } from '../../../services/images/storage/create-image';
import { buildMockNewImage } from '../../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../../test-utils/imps/build-mock-new-imp';
import { createImp } from '../../../test-utils/platform/create-imp';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { createTestExposureStore } from './create-test-exposure-store';
import { seedImpExposure } from './seed-imp-exposure';

async function setupTest() {
  const ctx = await createTestDatabase();
  const exposures = await createTestExposureStore(ctx.db);
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'base' }));

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'web', imageName: image.name, imageArtifactId: image.id }),
  );

  return { ...ctx, impID: toTagged<ImpID>(imp.id), store: exposures.store };
}

test('it stores the exposure supplied for an imp', async () => {
  const ctx = await setupTest();

  await seedImpExposure(ctx.db, ctx.impID, { auth: 'basic', user: 'visitor', hash: 'test-hash' });

  const exposure = await ctx.store.readExposure(ctx.impID);

  expect(exposure).toStrictEqual({ auth: 'basic', user: 'visitor', hash: 'test-hash' });
});

test('it takes the exposure of an imp away', async () => {
  const ctx = await setupTest();

  await seedImpExposure(ctx.db, ctx.impID, { auth: 'none', user: null, hash: null });
  await seedImpExposure(ctx.db, ctx.impID, null);

  const exposure = await ctx.store.readExposure(ctx.impID);

  expect(exposure).toBeNull();
});
