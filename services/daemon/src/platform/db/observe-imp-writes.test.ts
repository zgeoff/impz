import { expect, test } from 'bun:test';
import { buildSeedClaim } from '@impz/testing/stand-in/build-seed-claim';
import { toTagged } from '@zgeoff/std';
import type { ImpID } from '../../core/tables/types';
import { createImpdTables } from '../../impd/create-impd-tables';
import { createSetPeer } from '../../test-utils/imp-ops/create-set-peer';

async function setupTest() {
  const peer = await createSetPeer();

  const tables = await createImpdTables(
    peer.source.db,
    {
      withImp: () => {
        throw new Error('Unexpected turn.');
      },
      requireRunningImp: () => {
        throw new Error('Unexpected start.');
      },
      countTurnQueue: () => 0,
      tracker: { count: () => 0 },
    },
    null,
  );

  const core = tables.tableCore;
  const shown: unknown[] = [];
  const all: unknown[] = [];
  const id = toTagged<ImpID>(peer.impId);

  const read = async () => {
    const rows = await core.readViewImps([id]);

    return rows[0];
  };

  const follow = () => {
    core.imps.followImps('shown', (news) => {
      shown.push(news);
    });

    core.imps.followImps('all', (news) => {
      all.push(news);
    });
  };

  return { peer, core, shown, all, id, read, follow };
}

test('it hides the handed-over imp on the ticket-authorized claim change', async () => {
  const ctx = await setupTest();

  await ctx.peer.publishSleep();

  const before = await ctx.read();

  ctx.follow();

  await ctx.core.transact((trx) =>
    ctx.core.imps.writeImp(
      trx,
      { id: ctx.id, by: 'impd', token: buildSeedClaim(ctx.id, 'dev', 'sending', 't1').token },
      { claim: buildSeedClaim(ctx.id, 'dev', 'moved', 't1') },
    ),
  );

  const after = await ctx.read();

  expect(after?.claim?.ownerMay).toBe('remove');
  expect(ctx.all).toStrictEqual([{ before, after }]);
  expect(ctx.shown).toStrictEqual([{ before, after: null }]);
});

test('it reports the committed handover when a receiver accepts a fetched offer', async () => {
  const ctx = await setupTest();

  await ctx.peer.publishSleep();
  await ctx.peer.readSet();

  const before = await ctx.read();

  ctx.follow();

  const answer = await ctx.peer.post('accept');
  const after = await ctx.read();

  expect(answer).toMatchObject({ status: 200, body: { outcome: 'moved' } });
  expect(ctx.all).toStrictEqual([{ before, after }]);
  expect(ctx.shown).toStrictEqual([{ before, after: null }]);
});
