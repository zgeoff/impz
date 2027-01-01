import { expect, test } from 'bun:test';
import { listColdBoots, writeColdBootRow } from '../../platform/db/list-cold-boots';
import { createImp } from '../../platform/db/list-imps';
import { createImage } from '../../services/images/storage/create-image';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { buildMockNewImp } from '../imps/build-mock-new-imp';
import { createTestDatabase } from './create-test-database';
import { seedColdBootAt } from './seed-cold-boot-at';

test('it stamps the cold boot at the time', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await ctx.db
    .transaction()
    .execute((trx) =>
      writeColdBootRow(trx, imp.id, { bootId: 'boot-1', cause: 'recovery', at: new Date(1000) }),
    );

  await seedColdBootAt(ctx, 'boot-1', 5000);

  const boots = await listColdBoots(ctx.db, imp.id);

  expect(boots).toMatchObject([{ bootId: 'boot-1', at: new Date(5000).toISOString() }]);
});
