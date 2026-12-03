import { expect, test } from 'bun:test';
import { createTestArtifacts } from '../../../test-utils/vm/create-test-artifacts';
import { ArtifactTagTakenError } from './artifact-tag-taken-error';
import { readArtifactHolders } from './read-artifact-holders';

async function setupTest() {
  const ctx = await createTestArtifacts();

  ctx.seedImpDisk('imp-a', 'disk of a');

  return ctx;
}

test('#createArtifact commits the row, its tag and its holder, and keeps no operation holder', async () => {
  const ctx = await setupTest();

  const created = await ctx.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    tag: { scope: { imp: 'imp-a' }, name: 'before-upgrade' },
    holder: 'imp:imp-a',
  });

  const tagged = await ctx.artifacts.readTagged({
    scope: { imp: 'imp-a' },
    name: 'before-upgrade',
  });

  const holders = await readArtifactHolders(ctx.db, created.id);

  expect([created, tagged, holders, ctx.readStoredFile(created.id, 'disk.ext4')]).toStrictEqual([
    {
      id: expect.stringMatching(
        /^cp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
      ),
      kind: 'checkpoint',
      origin: { impId: 'imp-a' },
      parentId: null,
      storageKey: created.id,
      digest: null,
      sealError: null,
      sourceDigest: null,
      state: 'ready',
      parts: ['disk'],
      meta: null,
      sizeBytes: expect.any(Number),
      createdAt: expect.any(Date),
      lastUsedAt: expect.any(Date),
    },
    created,
    ['imp:imp-a'],
    'disk of a',
  ]);
});

test('#createArtifact keys the files by the new ID, so equal bytes never share files', async () => {
  const ctx = await setupTest();

  const request = {
    kind: 'template' as const,
    origin: null,
    source: { kind: 'imp-disk' as const, impId: 'imp-a' },
    holder: 'pin:owner' as const,
  };

  const first = await ctx.artifacts.createArtifact(request);
  const second = await ctx.artifacts.createArtifact(request);

  expect([
    first.id === second.id,
    ctx.readStoredNames(first.id),
    ctx.readStoredNames(second.id),
  ]).toStrictEqual([false, ['disk.ext4'], ['disk.ext4']]);
});

test('#createArtifact writes a tar source through the tree writer', async () => {
  const ctx = await setupTest();

  const path = ctx.seedTarFile('root.tar', 'rootfs bytes');

  const created = await ctx.artifacts.createArtifact({
    kind: 'image',
    origin: null,
    source: { kind: 'tar', path },
    tag: { scope: 'images', name: 'ubuntu' },
  });

  expect(ctx.readStoredFile(created.id, 'rootfs.ext4')).toBe('rootfs bytes');
});

test('#createArtifact holds its parent for the child', async () => {
  const ctx = await setupTest();

  const parent = await ctx.artifacts.createArtifact({
    kind: 'sleep',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    tag: { scope: { imp: 'imp-a' }, name: 'sleep' },
  });

  const child = await ctx.artifacts.createArtifact({
    kind: 'sleep',
    origin: { impId: 'imp-a' },
    parentId: parent.id,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'imp:imp-a',
  });

  expect([
    child.parentId === parent.id,
    await readArtifactHolders(ctx.db, parent.id),
  ]).toStrictEqual([true, [`artifact:${child.id}`]]);
});

test('#createArtifact refuses a tag that names another artifact and stores nothing', async () => {
  const ctx = await setupTest();

  const tag = { scope: { imp: 'imp-a' }, name: 'before-upgrade' };

  const first = await ctx.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    tag,
  });

  const second = ctx.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    tag,
  });

  await expect(second).rejects.toBeInstanceOf(ArtifactTagTakenError);

  const named = await ctx.artifacts.readTagged(tag);

  expect(named?.id).toBe(first.id);
});

test('#createArtifact refuses a tag that another artifact took while it ran, and drops its files', async () => {
  const ctx = await setupTest();

  const tag = { scope: { imp: 'imp-a' }, name: 'before-upgrade' };

  const first = await ctx.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'imp:imp-a',
  });

  // the tag is taken after the service's own check, as a concurrent create would take it
  const racing = ctx.createStack({
    ...ctx.storage,
    captureArtifactDisk: async (key, impId) => {
      const bytes = await ctx.storage.captureArtifactDisk(key, impId);

      await ctx.artifacts.holdArtifact(first.id, { tag });

      return bytes;
    },
  });

  const second = racing.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    tag,
  });

  await expect(second).rejects.toThrow(/was not created/u);

  const rows = await ctx.db.selectFrom('artifacts').select('id').execute();

  expect([rows, ctx.readStoredKeys()]).toStrictEqual([[{ id: first.id }], [first.id]]);
});

test('#createArtifact moves an image name to the new artifact', async () => {
  const ctx = await setupTest();

  const path = ctx.seedTarFile('root.tar', 'rootfs');
  const tag = { scope: 'images' as const, name: 'ubuntu' };

  const older = await ctx.artifacts.createArtifact({
    kind: 'image',
    origin: null,
    source: { kind: 'tar', path },
    tag,
  });

  const newer = await ctx.artifacts.createArtifact({
    kind: 'image',
    origin: null,
    source: { kind: 'tar', path },
    tag,
  });

  const named = await ctx.artifacts.readTagged(tag);

  expect([older.id === newer.id, named?.id === newer.id]).toStrictEqual([false, true]);
});

test('#createArtifact moves the sleep tag of an imp to the new artifact', async () => {
  const ctx = await setupTest();

  const tag = { scope: { imp: 'imp-a' }, name: 'sleep' };

  const request = {
    kind: 'sleep' as const,
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk' as const, impId: 'imp-a' },
    tag,
  };

  await ctx.artifacts.createArtifact(request);

  const newer = await ctx.artifacts.createArtifact(request);
  const named = await ctx.artifacts.readTagged(tag);

  expect(named?.id).toBe(newer.id);
});

test('#holdArtifact refuses an artifact that is being removed', async () => {
  const ctx = await setupTest();

  const created = await ctx.artifacts.createArtifact({
    kind: 'template',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
  });

  // the files stay, so the row stays `removing` after the pass
  const stuck = ctx.createStack({
    ...ctx.storage,
    removeArtifact: () => Promise.reject(new Error('disk busy')),
  });

  await expect(stuck.retention.reconcile(ctx.reconcilerContext)).rejects.toThrow(/disk busy/u);

  const held = ctx.artifacts.holdArtifact(created.id, { holder: 'imp:imp-a' });

  await expect(held).rejects.toMatchObject({ code: 'ARTIFACT_REMOVING' });
});

test('#releaseArtifact drops a hold once, and again with no effect, and keeps the files', async () => {
  const ctx = await setupTest();

  const created = await ctx.artifacts.createArtifact({
    kind: 'template',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'pin:owner',
  });

  await ctx.artifacts.releaseArtifact(created.id, { holder: 'pin:owner' });
  await ctx.artifacts.releaseArtifact(created.id, { holder: 'pin:owner' });

  expect([
    await readArtifactHolders(ctx.db, created.id),
    ctx.readStoredNames(created.id),
  ]).toStrictEqual([[], ['disk.ext4']]);
});

test('#readTagged finds the artifact a tag names, and none for a tag that names nothing', async () => {
  const ctx = await setupTest();

  const tag = { scope: 'boot' as const, name: 'default' };

  const created = await ctx.artifacts.createArtifact({
    kind: 'boot-template',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    tag,
  });

  const named = await ctx.artifacts.readTagged(tag);
  const other = await ctx.artifacts.readTagged({ scope: 'boot', name: 'other' });

  expect([named?.id, other]).toStrictEqual([created.id, undefined]);
});
