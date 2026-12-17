import { expect, test } from 'bun:test';
import { createTestArtifacts } from '../../test-utils/vm/create-test-artifacts';
import { readArtifactHolders } from '../../test-utils/vm/read-artifact-holders';
import { readFetchedSetHeld, readIsCopyHeld, releaseFetchedSet } from './release-fetched-set';

async function setupTest() {
  const ctx = await createTestArtifacts();

  await ctx.seed.impDisk('imp-a', 'disk');

  const holdArtifact = async (holder: `set:move-receive/${string}`) => {
    const created = await ctx.artifacts.createArtifact({
      kind: 'image',
      origin: null,
      source: { kind: 'imp-disk', impId: 'imp-a' },
      holder,
    });

    return ctx.requireCreated(created).id;
  };

  return { ...ctx, holdArtifact };
}

test('#readFetchedSetHeld gives the artifacts that the ticket holds, and none of another ticket', async () => {
  const ctx = await setupTest();
  const one = await ctx.holdArtifact('set:move-receive/ticket-a');
  const two = await ctx.holdArtifact('set:move-receive/ticket-a');

  await ctx.holdArtifact('set:move-receive/ticket-b');

  const held = await readFetchedSetHeld(ctx.db, 'ticket-a');

  expect([...held].toSorted()).toStrictEqual([one, two].toSorted());
});

test('#readFetchedSetHeld gives nothing for a ticket that holds no artifact', async () => {
  const ctx = await setupTest();

  await ctx.holdArtifact('set:move-receive/ticket-b');

  const held = await readFetchedSetHeld(ctx.db, 'ticket-a');

  expect(held).toStrictEqual([]);
});

test('#releaseFetchedSet drops the ticket holds on its artifacts and leaves another ticket its own', async () => {
  const ctx = await setupTest();
  const first = await ctx.holdArtifact('set:move-receive/ticket-a');
  const second = await ctx.holdArtifact('set:move-receive/ticket-a');
  const other = await ctx.holdArtifact('set:move-receive/ticket-b');

  await releaseFetchedSet({ db: ctx.db, artifacts: ctx.artifacts }, 'ticket-a');

  expect({
    first: await readArtifactHolders(ctx.db, first),
    second: await readArtifactHolders(ctx.db, second),
    other: await readArtifactHolders(ctx.db, other),
  }).toStrictEqual({ first: [], second: [], other: ['set:move-receive/ticket-b'] });
});

test('#readIsCopyHeld says no for a ticket that holds no artifact, and yes for one that does', async () => {
  const ctx = await setupTest();

  await ctx.holdArtifact('set:move-receive/ticket-b');

  const before = await readIsCopyHeld(ctx.db, 'ticket-a');

  await ctx.holdArtifact('set:move-receive/ticket-a');

  const after = await readIsCopyHeld(ctx.db, 'ticket-a');

  expect({ before, after }).toStrictEqual({ before: false, after: true });
});

test('#readIsCopyHeld says yes when the read fails', async () => {
  const ctx = await setupTest();

  await ctx.db.destroy();

  const isHeld = await readIsCopyHeld(ctx.db, 'ticket-a');

  expect(isHeld).toBe(true);
});
