import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { writeArtifactHold } from '../../core/files/artifacts/write-artifact-hold';
import { createImage, readImageArtifact } from '../../services/images/storage/create-image';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { createTestDatabase } from './create-test-database';
import { seedArtifactGone } from './seed-artifact-gone';
import { seedImageUnnamed } from './seed-image-unnamed';

test('it removes the artifact with its holders, and keeps the others', async () => {
  const ctx = await createTestDatabase();
  const gone = await createImage(ctx.db, buildMockNewImage({ name: 'gone' }));
  const kept = await createImage(ctx.db, buildMockNewImage({ name: 'kept' }));

  await seedImageUnnamed(ctx, { artifactId: gone.id });

  const hold = await ctx.db
    .transaction()
    .execute((trx) => writeArtifactHold(trx, gone.id, { holder: 'pin:owner' }));

  invariant(hold === 'held');

  await seedArtifactGone(ctx, { artifactId: gone.id });

  const goneArtifact = await readImageArtifact(ctx.db, gone.id);
  const keptArtifact = await readImageArtifact(ctx.db, kept.id);

  expect({ isGone: goneArtifact === undefined, keptID: keptArtifact?.id }).toStrictEqual({
    isGone: true,
    keptID: kept.id,
  });
});
