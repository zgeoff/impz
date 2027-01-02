import { expect, test } from 'bun:test';
import { createImage } from '../../impd/images/create-image';
import { buildMockNewImp } from '../../test-utils/core/build-mock-new-imp';
import { createImp } from '../../test-utils/platform/create-imp';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { removeImp } from '../../test-utils/platform/remove-imp';
import { updateImpMove } from '../../test-utils/platform/seed-move-claim';
import { buildMockNewImage } from '../../test-utils/services/build-mock-new-image';
import { createTurns } from '../turns/create-turns';
import { checkHeldClaim } from './check-held-claim';

async function setupTest() {
  const database = await createTestDatabase();
  const image = await createImage(database.db, buildMockNewImage());

  const imp = await createImp(
    database.db,
    buildMockNewImp({ name: 'fern', imageName: image.name, imageArtifactId: image.id }),
  );

  return { db: database.db, imp, turns: createTurns(() => {}) };
}

test('it finds nothing against a turn on an imp that no claim holds', async () => {
  const ctx = await setupTest();

  const refusal = await ctx.turns.withImp(ctx.imp.id, () =>
    ctx.turns.withRecord(ctx.imp, (held) => checkHeldClaim(ctx.db, held, 'run')),
  );

  expect(refusal).toBeNull();
});

test('it answers with the refusal of a claim that came during the turn', async () => {
  const ctx = await setupTest();

  const refusal = await ctx.turns.withImp(ctx.imp.id, () =>
    ctx.turns.withRecord(ctx.imp, async (held) => {
      await updateImpMove(ctx.db, ctx.imp.id, 'sending');

      return checkHeldClaim(ctx.db, held, 'run');
    }),
  );

  expect(refusal).toMatchObject({ code: 'MOVING' });
});

test('it answers NOT_FOUND for an imp that went during the turn', async () => {
  const ctx = await setupTest();

  const refusal = await ctx.turns.withImp(ctx.imp.id, () =>
    ctx.turns.withRecord(ctx.imp, async (held) => {
      await removeImp(ctx.db, ctx.imp.id);

      return checkHeldClaim(ctx.db, held, 'remove');
    }),
  );

  expect(refusal).toMatchObject({ code: 'NOT_FOUND', data: { kind: 'imp', name: 'fern' } });
});
