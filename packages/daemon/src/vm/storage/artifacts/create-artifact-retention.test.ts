import { expect, test } from 'bun:test';
import { createTestArtifacts } from '../../../test-utils/vm/create-test-artifacts';
import { readArtifactHolders } from './read-artifact-holders';

async function setupTest() {
  const ctx = await createTestArtifacts();

  ctx.seedImpDisk('imp-a', 'disk of a');

  const readIds = async () => {
    const rows = await ctx.db.selectFrom('artifacts').select('id').orderBy('created_at').execute();

    return rows.map((row) => row.id);
  };

  return { ...ctx, readIds };
}

test('it keeps an artifact that a tag names', async () => {
  const ctx = await setupTest();

  const tagged = await ctx.artifacts.createArtifact({
    kind: 'image',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    tag: { scope: 'images', name: 'ubuntu' },
  });

  await ctx.retention.reconcile(ctx.reconcilerContext);

  expect([await ctx.readIds(), ctx.readStoredKeys()]).toStrictEqual([[tagged.id], [tagged.id]]);
});

test('it keeps an artifact that a holder names', async () => {
  const ctx = await setupTest();

  const held = await ctx.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'imp:imp-a',
  });

  await ctx.retention.reconcile(ctx.reconcilerContext);

  expect([await ctx.readIds(), ctx.readStoredKeys()]).toStrictEqual([[held.id], [held.id]]);
});

test('it removes the files and the row of an artifact with no tag and no holder', async () => {
  const ctx = await setupTest();

  const orphan = await ctx.artifacts.createArtifact({
    kind: 'template',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
  });

  const result = await ctx.retention.reconcile(ctx.reconcilerContext);

  expect([result.outcome, await ctx.readIds(), ctx.readStoredNames(orphan.id)]).toStrictEqual([
    'changed',
    [],
    null,
  ]);
});

test('it removes an artifact after its last tag is released', async () => {
  const ctx = await setupTest();

  const tag = { scope: { imp: 'imp-a' }, name: 'before-upgrade' };

  const labelled = await ctx.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    tag,
  });

  await ctx.artifacts.releaseArtifact(labelled.id, { tag });
  await ctx.retention.reconcile(ctx.reconcilerContext);

  const ids = await ctx.readIds();

  expect(ids).toStrictEqual([]);
});

test('it keeps a row that is being removed when its files stay, and removes it on the next pass', async () => {
  const ctx = await setupTest();

  const orphan = await ctx.artifacts.createArtifact({
    kind: 'template',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
  });

  const failing = ctx.createStack({
    ...ctx.storage,
    removeArtifact: () => Promise.reject(new Error('disk busy')),
  });

  const failed = failing.retention.reconcile(ctx.reconcilerContext);

  await expect(failed).rejects.toThrow(/disk busy/u);

  const stateAfterFailure = await ctx.db
    .selectFrom('artifacts')
    .select('state')
    .where('id', '=', orphan.id)
    .executeTakeFirst();

  await ctx.retention.reconcile(ctx.reconcilerContext);

  expect([
    stateAfterFailure?.state,
    await ctx.readIds(),
    ctx.readStoredNames(orphan.id),
  ]).toStrictEqual(['removing', [], null]);
});

test('it drops the hold of a child on its parent only after the files of the child are gone', async () => {
  const ctx = await setupTest();

  const parent = await ctx.artifacts.createArtifact({
    kind: 'sleep',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'pin:owner',
  });

  const child = await ctx.artifacts.createArtifact({
    kind: 'sleep',
    origin: { impId: 'imp-a' },
    parentId: parent.id,
    source: { kind: 'imp-disk', impId: 'imp-a' },
  });

  await ctx.artifacts.releaseArtifact(parent.id, { holder: 'pin:owner' });

  const stuck = ctx.createStack({
    ...ctx.storage,
    removeArtifact: (key) =>
      key === child.id ? Promise.reject(new Error('disk busy')) : ctx.storage.removeArtifact(key),
  });

  await expect(stuck.retention.reconcile(ctx.reconcilerContext)).rejects.toThrow(/disk busy/u);

  const heldWhileChildFiles = await readArtifactHolders(ctx.db, parent.id);

  await ctx.retention.reconcile(ctx.reconcilerContext);

  const heldAfterChild = await readArtifactHolders(ctx.db, parent.id);

  await ctx.retention.reconcile(ctx.reconcilerContext);

  expect([
    heldWhileChildFiles,
    heldAfterChild,
    await ctx.readIds(),
    ctx.readStoredKeys(),
  ]).toStrictEqual([[`artifact:${child.id}`], [], [], []]);
});
