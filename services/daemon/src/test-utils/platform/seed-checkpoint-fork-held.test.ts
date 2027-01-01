import { expect, test } from 'bun:test';
import { createImp } from '../../platform/db/list-imps';
import { createImage } from '../../services/images/storage/create-image';
import { buildMockNewCheckpoint } from '../imp-ops/build-mock-new-checkpoint';
import { seedAdoptedCheckpoint } from '../imp-ops/seed-adopted-checkpoint';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { buildMockNewImp } from '../imps/build-mock-new-imp';
import { createTestDatabase } from './create-test-database';
import { seedCheckpointForkHeld } from './seed-checkpoint-fork-held';

test('it leaves the fork as the only holder and drops the label', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const checkpoint = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ impId: imp.id, label: 'clean' }),
  );

  await seedCheckpointForkHeld(ctx, {
    checkpointId: checkpoint.id,
    impId: imp.id,
    forkId: 'fork',
  });

  const holds = await ctx.db
    .selectFrom('file_holds')
    .select(['holder', 'label'])
    .where('artifact_id', '=', checkpoint.id)
    .execute();

  expect(holds).toStrictEqual([{ holder: 'imp:fork:disk', label: null }]);
});
