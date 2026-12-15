import { expect, test } from 'bun:test';
import { createCheckedGrant, createSecret } from '../../platform/db/create-checked-grant';
import { createImage } from '../../platform/db/create-image';
import { createImp } from '../../platform/db/list-imps';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { buildMockNewImp } from '../imps/build-mock-new-imp';
import { createTestDatabase } from './create-test-database';
import { seedGrantGeneration } from './seed-grant-generation';

test('it gives every grant the generation', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await createSecret(
    ctx.db,
    { name: 'npm', kind: 'static', rules: [], valueFile: 'npm' },
    Date.now(),
  );

  await createCheckedGrant(ctx.db, { impId: imp.id, secretName: 'npm', authority: null });
  await seedGrantGeneration(ctx, 'other');

  const rows = await ctx.db.selectFrom('grants').select('secret_generation').execute();

  expect(rows).toStrictEqual([{ secret_generation: 'other' }]);
});
