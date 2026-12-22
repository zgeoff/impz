import { expect, test } from 'bun:test';
import { createImage } from '../../platform/db/create-image';
import { createImp, readImpById, updateImpMove } from '../../platform/db/list-imps';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { buildMockNewImp } from '../imps/build-mock-new-imp';
import { createTestDatabase } from './create-test-database';
import { seedImpMoveState } from './seed-imp-move-state';

test('it sets a move mark that updateImpMove refuses', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, moveState: 'moved' }),
  );

  await expect(updateImpMove(ctx.db, imp.id, 'sending')).rejects.toThrow(/cannot go from moved/u);

  await seedImpMoveState(ctx, imp.id, 'sending');

  const seeded = await readImpById(ctx.db, imp.id);

  expect(seeded?.moveState).toBe('sending');
});
