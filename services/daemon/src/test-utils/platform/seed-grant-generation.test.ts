import { expect, test } from 'bun:test';
import { createImp } from '../../platform/db/list-imps';
import { createImage } from '../../services/images/storage/create-image';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { buildMockNewImp } from '../imps/build-mock-new-imp';
import { seedGrant } from '../secrets/seed-grant';
import { createTestDatabase } from './create-test-database';
import { seedGrantGeneration } from './seed-grant-generation';
import { seedSecret } from './seed-secret';

test('it gives every grant the generation', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await seedSecret(ctx, { name: 'npm', kind: 'static', rules: [], valueFile: 'npm' });
  await seedGrant(ctx, imp.name, 'npm');
  await seedGrantGeneration(ctx, 'other');

  const rows = await ctx.db.selectFrom('grants').select('secret_generation').execute();

  expect(rows).toStrictEqual([{ secret_generation: 'other' }]);
});
