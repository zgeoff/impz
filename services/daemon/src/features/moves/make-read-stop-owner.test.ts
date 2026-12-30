import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { buildClaimToken } from '../../core/claims/build-claim-token';
import { readImpById } from '../../platform/db/list-imps';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { runSql } from '../../test-utils/platform/run-sql';
import { seedImp } from '../../test-utils/platform/seed-imp';
import { seedOperation } from '../../test-utils/platform/seed-operation';
import { makeReadStopOwner } from './make-read-stop-owner';

async function setupTest() {
  const ctx = await createTestDatabase();
  const imp = await seedImp(ctx);

  const readOwner = makeReadStopOwner(ctx.db, {
    buildToken: (key) => buildClaimToken('moves', key),
  });

  const createStop = async (parentKind: string, parentTarget: string) => {
    const base = { state: 'queued', params: {}, nowMs: 1 } as const;

    const parent = await seedOperation(ctx.db, {
      ...base,
      kind: parentKind,
      targetId: parentTarget,
    });

    const stop = await seedOperation(ctx.db, { ...base, kind: 'imp.stop', targetId: imp.id });

    await runSql(ctx.db, 'UPDATE operations SET parent_id = ? WHERE id = ?', [parent, stop]);

    return { parentId: parent, stopId: stop };
  };

  return {
    ...ctx,
    imp,
    createStop,
    writeClaimKey: (key: string) =>
      runSql(
        ctx.db,
        `UPDATE imps SET claim_feature = 'moves', claim_key = ?, claim_owner_may = 'keep',
           claim_hidden = 0, claim_refusal = '{"kind":"refused","code":"MOVING","message":"held"}'`,
        [key],
      ),
    readStopOwner: async (stopId: string) => {
      const current = await readImpById(ctx.db, imp.id);

      invariant(current);

      return readOwner(stopId, current);
    },
  };
}

test('it finds no owner of a stop that no move start asked for', async () => {
  const ctx = await setupTest();
  const work = await ctx.createStop('image.build', ctx.imp.id);
  const owner = await ctx.readStopOwner(work.stopId);

  expect(owner).toStrictEqual({ kind: 'none' });
});

test('it gives the token of the start that still claims the imp', async () => {
  const ctx = await setupTest();
  const work = await ctx.createStop('move-start', ctx.imp.id);

  await ctx.writeClaimKey(`starting/${work.parentId}`);

  const owner = await ctx.readStopOwner(work.stopId);

  expect(owner).toStrictEqual({
    kind: 'holds',
    token: buildClaimToken('moves', `starting/${work.parentId}`),
  });
});

test('it says the owner is gone once the start claims the imp no more', async () => {
  const ctx = await setupTest();
  const work = await ctx.createStop('move-start', ctx.imp.id);
  const owner = await ctx.readStopOwner(work.stopId);

  expect(owner).toStrictEqual({ kind: 'gone' });
});

test('it says the owner is gone when another start claims the imp', async () => {
  const ctx = await setupTest();
  const work = await ctx.createStop('move-start', ctx.imp.id);

  await ctx.writeClaimKey('starting/another');

  const owner = await ctx.readStopOwner(work.stopId);

  expect(owner).toStrictEqual({ kind: 'gone' });
});

test('it says the owner is gone when the start moves another imp', async () => {
  const ctx = await setupTest();
  const work = await ctx.createStop('move-start', 'another');

  await ctx.writeClaimKey(`starting/${work.parentId}`);

  const owner = await ctx.readStopOwner(work.stopId);

  expect(owner).toStrictEqual({ kind: 'gone' });
});
