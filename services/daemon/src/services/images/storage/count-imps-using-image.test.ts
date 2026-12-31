import { expect, test } from 'bun:test';
import { createImage } from '../../../platform/db/create-image';
import { createImp } from '../../../platform/db/list-imps';
import { buildMockNewImage } from '../../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../../test-utils/imps/build-mock-new-imp';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { countImpsUsingImage } from './count-imps-using-image';

test('it counts the imps made from the image of that name', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'base' }));
  const other = await createImage(ctx.db, buildMockNewImage({ name: 'other' }));

  await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, slot: 0 }),
  );

  await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, slot: 1, ip: '10.66.0.3' }),
  );

  await createImp(
    ctx.db,
    buildMockNewImp({ imageName: other.name, imageArtifactId: other.id, slot: 2, ip: '10.66.0.4' }),
  );

  const base = await countImpsUsingImage(ctx.db, 'base');
  const single = await countImpsUsingImage(ctx.db, 'other');

  expect({ base, single }).toStrictEqual({ base: 2, single: 1 });
});
