import { expect, test } from 'bun:test';
import { readImpById } from '../../core/rows/list-imps';
import { createImage } from '../../services/images/storage/create-image';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { buildMockNewImp } from '../imps/build-mock-new-imp';
import { createImp } from './create-imp';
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
    claim: { ownerMay: 'keep', isHidden: false, refusal: { code: 'MOVING' } },
  });
});

test.each([
  ['a sending claim on an unclaimed imp', {}, 'sending', 'MOVING'],
  ['a receiving claim on an unclaimed imp', {}, 'receiving', 'ARRIVING'],
  ['a moved claim in place of a sending one', { moveState: 'sending' }, 'moved', 'MOVED'],
  ['no claim in place of a sending one', { moveState: 'sending' }, null, undefined],
  ['no claim in place of a receiving one', { moveState: 'receiving' }, null, undefined],
  ['no claim in place of a moved one', { moveState: 'moved' }, null, undefined],
] as const)('it seeds %s', async (_kind, start, state, code) => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, ...start }),
  );

  const seeded = await updateImpMove(ctx.db, imp.id, state);

  expect(seeded.claim?.refusal.code).toBe(code);
});
