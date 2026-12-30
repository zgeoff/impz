import { expect, test } from 'bun:test';
import { createImage } from '../../platform/db/create-image';
import { createImp, readImpById } from '../../platform/db/list-imps';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { buildMockNewImp } from '../imps/build-mock-new-imp';
import { createTestDatabase } from './create-test-database';
import { updateImpMove } from './seed-move-claim';

test('it seeds a sending claim on an imp whose test fixture starts with a moved claim', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, moveState: 'moved' }),
  );

  await updateImpMove(ctx.db, imp.id, 'sending');

  const seeded = await readImpById(ctx.db, imp.id);

  expect(seeded).toMatchObject({
    moveState: 'sending',
    claim: { ownerMay: 'keep', isHidden: false },
  });
});
