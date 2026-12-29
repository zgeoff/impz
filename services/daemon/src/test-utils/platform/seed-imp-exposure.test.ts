import { expect, test } from 'bun:test';
import { createImage } from '../../platform/db/create-image';
import { createImp } from '../../platform/db/list-imps';
import { readPublicImp } from '../../platform/db/read-public-imp';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { buildMockNewImp } from '../imps/build-mock-new-imp';
import { createTestDatabase } from './create-test-database';
import { seedImpExposure } from './seed-imp-exposure';

function setupTest() {
  return createTestDatabase();
}

test('it stores the public auth supplied for an imp', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'base' }));

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'web', imageName: image.name, imageArtifactId: image.id }),
  );

  await seedImpExposure(ctx.db, imp.id, { auth: 'basic', user: 'visitor', hash: 'test-hash' });

  const publicImp = await readPublicImp(ctx.db, 'web');

  expect(publicImp?.stored).toStrictEqual({ auth: 'basic', user: 'visitor', hash: 'test-hash' });
});
