import { expect, test } from 'bun:test';
import { readImpById } from '../../platform/db/list-imps';
import { createImage } from '../../services/images/storage/create-image';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { buildMockNewImp } from '../imps/build-mock-new-imp';
import { createImp } from './create-imp';
import { createTestDatabase } from './create-test-database';
import { seedImpIdentityResetPending } from './seed-imp-identity-reset-pending';

test('it marks the imp as pending its identity reset', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await seedImpIdentityResetPending(ctx, imp.id);

  const seeded = await readImpById(ctx.db, imp.id);

  expect(seeded?.isIdentityResetPending).toBe(true);
});
