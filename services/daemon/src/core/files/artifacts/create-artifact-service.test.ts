import { expect, test } from 'bun:test';
import { chmodSync } from 'node:fs';
import { join } from 'node:path';
import { readOperationsOfKind } from '@impz/durable';
import invariant from 'tiny-invariant';
import { withImpTransaction } from '../../../platform/db/with-imp-transaction';
import { listImages, readImageArtifact } from '../../../services/images/storage/create-image';
import { seedImageAlias } from '../../../test-utils/platform/seed-image-alias';
import { createTestArtifacts } from '../../../test-utils/vm/create-test-artifacts';
import { readArtifactHolders } from '../../../test-utils/vm/read-artifact-holders';
import { readArtifacts } from '../../../test-utils/vm/read-artifacts';
import { buildArtifactsDir } from '../../../vm/storage/build-imp-paths';
import { ARTIFACT_CREATE_KIND } from './constants';

const IS_ROOT = process.getuid?.() === 0;

function setupTest() {
  return createTestArtifacts();
}

test('#createArtifact commits the row with its tag and its holder', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const result = await ctx.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    tag: { scope: { imp: 'imp-a' }, name: 'before-upgrade' },
    holder: 'imp:imp-a',
  });

  expect(result).toStrictEqual({
    kind: 'created',
    artifact: {
      id: expect.stringMatching(
        /^cp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
      ),
      kind: 'checkpoint',
      origin: { impId: 'imp-a' },
      parentId: null,
      storageKey: expect.stringMatching(/^cp-/u),
      digest: null,
      sealError: null,
      state: 'ready',
      parts: ['disk'],
      meta: null,
      sizeBytes: expect.any(Number),
      createdAt: new Date(Date.UTC(2026, 0, 1)),
      lastUsedAt: new Date(Date.UTC(2026, 0, 1)),
    },
  });
});

test('#createArtifact keeps the tag, the holder and the files of the row it commits', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const createdResult = await ctx.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    tag: { scope: { imp: 'imp-a' }, name: 'before-upgrade' },
    holder: 'imp:imp-a',
  });

  const created = ctx.requireCreated(createdResult);

  const tagged = await ctx.artifacts.readTagged({
    scope: { imp: 'imp-a' },
    name: 'before-upgrade',
  });

  expect({
    tagged,
    holders: await readArtifactHolders(ctx.db, created.id),
    disk: ctx.readStoredFile(created.storageKey, 'disk.ext4'),
  }).toStrictEqual({ tagged: created, holders: ['imp:imp-a'], disk: 'disk of a' });
});

test('#createArtifact keys the files by the new ID, so equal bytes never share files', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const request = {
    kind: 'template' as const,
    origin: null,
    source: { kind: 'imp-disk' as const, impId: 'imp-a' },
    holder: 'pin:owner' as const,
  };

  const firstResult = await ctx.artifacts.createArtifact(request);

  const first = ctx.requireCreated(firstResult);

  const secondResult = await ctx.artifacts.createArtifact(request);

  const second = ctx.requireCreated(secondResult);

  expect(ctx.readStoredKeys()).toStrictEqual([first.id, second.id].toSorted());
});

test('#createArtifact writes a tar source as an ext4 image that holds its files', async () => {
  const ctx = await setupTest();
  const path = await ctx.seed.tarArchive('root.tar', { 'etc/hostname': 'imp-a\n' });

  const createdResult = await ctx.artifacts.createArtifact({
    kind: 'image',
    origin: null,
    source: { kind: 'tar', path },
    tag: { scope: 'images', name: 'ubuntu' },
  });

  const created = ctx.requireCreated(createdResult);
  const image = join(buildArtifactsDir(ctx.dataDir), created.storageKey, 'rootfs.ext4');

  const content = await ctx.readExt4File(image, '/etc/hostname');

  expect(content).toBe('imp-a\n');
});

test('#createArtifact keeps the config of a tar source as the file the image reads', async () => {
  const ctx = await setupTest();
  const path = await ctx.seed.tarArchive('root.tar', { hello: 'hi' });

  const createdResult = await ctx.artifacts.createArtifact({
    kind: 'image',
    origin: null,
    source: { kind: 'tar', path, config: { Env: ['A=1'] } },
    tag: { scope: 'images', name: 'ubuntu' },
  });

  const created = ctx.requireCreated(createdResult);
  const image = join(buildArtifactsDir(ctx.dataDir), created.storageKey, 'rootfs.ext4');

  const content = await ctx.readExt4File(image, '/etc/imp/image.json');

  expect(JSON.parse(content)).toStrictEqual({ env: ['A=1'], user: '', workdir: '' });
});

test('#createArtifact records the digest of the source it was told', async () => {
  const ctx = await setupTest();
  const path = await ctx.seed.tarArchive('root.tar', { hello: 'hi' });

  const createdResult = await ctx.artifacts.createArtifact({
    kind: 'image',
    origin: null,
    source: { kind: 'tar', path },
    sourceDigest: 'sha256:aaaa',
    tag: { scope: 'images', name: 'ubuntu' },
  });

  const created = ctx.requireCreated(createdResult);

  const image = await readImageArtifact(ctx.db, created.id);

  expect(image?.digest).toBe('sha256:aaaa');
});

test('#createArtifact records the ID of the imp that a template was made from', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const createdResult = await ctx.artifacts.createArtifact({
    kind: 'template',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    meta: { sourceImpID: 'imp-a' },
  });

  const created = ctx.requireCreated(createdResult);

  const template = await readImageArtifact(ctx.db, created.id);

  expect(template?.sourceImpID).toBe('imp-a');
});

test('#createArtifact holds its parent for the child', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const parentResult = await ctx.artifacts.createArtifact({
    kind: 'sleep',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    tag: { scope: { imp: 'imp-a' }, name: 'sleep' },
  });

  const parent = ctx.requireCreated(parentResult);

  const childResult = await ctx.artifacts.createArtifact({
    kind: 'sleep',
    origin: { impId: 'imp-a' },
    parentId: parent.id,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'imp:imp-a',
  });

  const child = ctx.requireCreated(childResult);

  expect({
    parentId: child.parentId,
    parentHolders: await readArtifactHolders(ctx.db, parent.id),
  }).toStrictEqual({ parentId: parent.id, parentHolders: [`artifact:${child.id}`] });
});

test('#createArtifact refuses a tag that names another artifact', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const request = {
    kind: 'checkpoint' as const,
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk' as const, impId: 'imp-a' },
    tag: { scope: { imp: 'imp-a' }, name: 'before-upgrade' },
  };

  const firstResult = await ctx.artifacts.createArtifact(request);

  const first = ctx.requireCreated(firstResult);

  const second = await ctx.artifacts.createArtifact(request);

  expect(second).toStrictEqual({
    kind: 'refused',
    refusal: {
      code: 'ARTIFACT_TAG_TAKEN',
      tag: { scope: 'imp:imp-a', name: 'before-upgrade' },
      artifactId: first.id,
    },
  });

  expect(ctx.readStoredKeys()).toStrictEqual([first.id]);
});

test('#createArtifact refuses a tag that another artifact took while it ran, and drops its files', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const tag = { scope: { imp: 'imp-a' }, name: 'before-upgrade' };

  const firstResult = await ctx.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'imp:imp-a',
  });

  const first = ctx.requireCreated(firstResult);

  const racing = ctx.createStack({
    storage: {
      ...ctx.storage,
      captureArtifactDisk: async (key, impId) => {
        const bytes = await ctx.storage.captureArtifactDisk(key, impId);

        await ctx.artifacts.holdArtifact(first.id, { tag });

        return bytes;
      },
    },
  });

  const second = await racing.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    tag,
  });

  expect(second).toStrictEqual({
    kind: 'refused',
    refusal: {
      code: 'ARTIFACT_TAG_TAKEN',
      tag: { scope: 'imp:imp-a', name: 'before-upgrade' },
      artifactId: first.id,
    },
  });

  const idsRows = await readArtifacts(ctx.db);

  expect({
    ids: idsRows.map((artifact) => artifact.id),
    keys: ctx.readStoredKeys(),
  }).toStrictEqual({ ids: [first.id], keys: [first.id] });
});

test('#createArtifact still refuses a taken tag after the other artifact released it during cleanup', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const tag = { scope: { imp: 'imp-a' }, name: 'before-upgrade' };

  const firstResult = await ctx.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'imp:imp-a',
  });

  const first = ctx.requireCreated(firstResult);

  const racing = ctx.createStack({
    storage: {
      ...ctx.storage,
      captureArtifactDisk: async (key, impId) => {
        const bytes = await ctx.storage.captureArtifactDisk(key, impId);

        await ctx.artifacts.holdArtifact(first.id, { tag });

        return bytes;
      },
      removeArtifact: async (key) => {
        await ctx.artifacts.releaseArtifact(first.id, { tag });
        await ctx.storage.removeArtifact(key);
      },
    },
  });

  const second = await racing.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    tag,
  });

  expect(second).toStrictEqual({
    kind: 'refused',
    refusal: {
      code: 'ARTIFACT_TAG_TAKEN',
      tag: { scope: 'imp:imp-a', name: 'before-upgrade' },
      artifactId: first.id,
    },
  });
});

test.each([{ holder: 'pin:' as const }, { holder: 'imp:' as const }])(
  '#createArtifact refuses the empty holder $holder and creates nothing',
  async (row) => {
    const ctx = await setupTest();

    await ctx.seed.impDisk('imp-a', 'disk of a');

    const result = await ctx.artifacts.createArtifact({
      kind: 'template',
      origin: null,
      source: { kind: 'imp-disk', impId: 'imp-a' },
      holder: row.holder,
    });

    expect({ result, keys: ctx.readStoredKeys() }).toStrictEqual({
      result: {
        kind: 'refused',
        refusal: { code: 'ARTIFACT_HOLDER_INVALID', holder: row.holder },
      },
      keys: [],
    });
  },
);

test('#createArtifact moves an image name to the new artifact', async () => {
  const ctx = await setupTest();
  const path = await ctx.seed.tarArchive('root.tar', { hello: 'hi' });

  const tag = { scope: 'images' as const, name: 'ubuntu' };

  const request = {
    kind: 'image' as const,
    origin: null,
    source: { kind: 'tar' as const, path },
    tag,
  };

  await ctx.artifacts.createArtifact(request);

  const newerResult = await ctx.artifacts.createArtifact(request);

  const newer = ctx.requireCreated(newerResult);

  const tagged = await ctx.artifacts.readTagged(tag);

  expect(tagged).toStrictEqual(newer);
});

test('#createArtifact moves an image name that has an alias, and leaves the other names', async () => {
  const ctx = await setupTest();
  const path = await ctx.seed.tarArchive('root.tar', { hello: 'hi' });

  const request = {
    kind: 'image' as const,
    origin: null,
    source: { kind: 'tar' as const, path },
    tag: { scope: 'images' as const, name: 'ubuntu' },
  };

  const olderResult = await ctx.artifacts.createArtifact(request);

  const older = ctx.requireCreated(olderResult);

  await ctx.artifacts.holdArtifact(older.id, { tag: { scope: 'images', name: 'other' } });

  seedImageAlias(ctx, 'agent', { name: 'ubuntu' });

  const newerResult = await ctx.artifacts.createArtifact(request);

  const newer = ctx.requireCreated(newerResult);

  const images = await listImages(ctx.db);
  const aliases = await ctx.db.selectFrom('image_aliases').selectAll().execute();

  expect({
    names: images.map((image) => ({ name: image.name, id: image.id })),
    aliases,
  }).toStrictEqual({
    names: [
      { name: 'other', id: older.id },
      { name: 'ubuntu', id: newer.id },
    ],
    aliases: [{ alias: 'agent', name: 'ubuntu' }],
  });
});

test('#createArtifact moves the sleep tag of an imp to the new sleep artifact', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const tag = { scope: { imp: 'imp-a' }, name: 'sleep' };

  const request = {
    kind: 'sleep' as const,
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk' as const, impId: 'imp-a' },
    tag,
  };

  await ctx.artifacts.createArtifact(request);

  const newerResult = await ctx.artifacts.createArtifact(request);

  const newer = ctx.requireCreated(newerResult);

  const tagged = await ctx.artifacts.readTagged(tag);

  expect(tagged).toStrictEqual(newer);
});

test('#createArtifact refuses a checkpoint that takes the sleep tag, and the tag stays', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const tag = { scope: { imp: 'imp-a' }, name: 'sleep' };

  const sleepResult = await ctx.artifacts.createArtifact({
    kind: 'sleep',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    tag,
  });

  const sleep = ctx.requireCreated(sleepResult);

  const checkpoint = await ctx.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    tag,
  });

  expect(checkpoint).toStrictEqual({
    kind: 'refused',
    refusal: { code: 'ARTIFACT_TAG_RESERVED', tag: { scope: 'imp:imp-a', name: 'sleep' } },
  });

  const tagged = await ctx.artifacts.readTagged(tag);

  expect(tagged).toStrictEqual(sleep);
});

test('#createArtifact returns a row that retention cannot take before the caller reads it', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const racing = ctx.createStack({
    afterRun: async () => {
      await ctx.retention.reconcile(ctx.reconcilerContext);
    },
  });

  const result = await racing.artifacts.createArtifact({
    kind: 'template',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
  });

  expect(result).toStrictEqual({
    kind: 'created',
    artifact: expect.objectContaining({ state: 'ready' }),
  });
});

test('#createArtifact throws when its capture fails, and keeps no file', async () => {
  const ctx = await setupTest();

  const created = ctx.artifacts.createArtifact({
    kind: 'template',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-none' },
  });

  await expect(created).rejects.toThrow(/ENOENT/u);

  expect(ctx.readStoredKeys()).toStrictEqual([]);
});

test.skipIf(IS_ROOT)(
  '#createArtifact keeps the hold on the parent while the undo cannot remove the staged files',
  async () => {
    const ctx = await setupTest();

    await ctx.seed.impDisk('imp-a', 'disk of a');

    const parentResult = await ctx.artifacts.createArtifact({
      kind: 'sleep',
      origin: { impId: 'imp-a' },
      source: { kind: 'imp-disk', impId: 'imp-a' },
      holder: 'imp:imp-a',
    });

    const parent = ctx.requireCreated(parentResult);

    const path = await ctx.seed.tarArchive('root.tar', { hello: 'hi' });

    const failing = ctx.createStack({
      writeTree: () => {
        ctx.blockRemoval();

        return Promise.reject(new Error('disk full'));
      },
    });

    const created = failing.artifacts.createArtifact({
      kind: 'template',
      origin: null,
      parentId: parent.id,
      source: { kind: 'tar', path },
    });

    await expect(created).rejects.toThrow('disk full');

    const [, operation] = await readOperationsOfKind(ctx.db, ARTIFACT_CREATE_KIND);
    const holders = await readArtifactHolders(ctx.db, parent.id);

    chmodSync(buildArtifactsDir(ctx.dataDir), 0o700);
    invariant(operation, 'the create ran as an operation');

    expect({
      state: operation.state,
      parentHolders: holders,
      keys: ctx.readStoredKeys(),
    }).toStrictEqual({
      state: 'running',
      parentHolders: ['imp:imp-a', `operation:${operation.id}`],
      keys: [`new-${operation.id}`, parent.id].toSorted(),
    });
  },
);

test.skipIf(IS_ROOT)(
  '#createArtifact drops the hold on the parent once a later recovery removes the staged files',
  async () => {
    const ctx = await setupTest();

    await ctx.seed.impDisk('imp-a', 'disk of a');

    const parentResult = await ctx.artifacts.createArtifact({
      kind: 'sleep',
      origin: { impId: 'imp-a' },
      source: { kind: 'imp-disk', impId: 'imp-a' },
      holder: 'imp:imp-a',
    });

    const parent = ctx.requireCreated(parentResult);

    const path = await ctx.seed.tarArchive('root.tar', { hello: 'hi' });

    const failing = ctx.createStack({
      writeTree: () => {
        ctx.blockRemoval();

        return Promise.reject(new Error('disk full'));
      },
    });

    await failing.artifacts
      .createArtifact({
        kind: 'template',
        origin: null,
        parentId: parent.id,
        source: { kind: 'tar', path },
      })
      .catch(() => null);

    chmodSync(buildArtifactsDir(ctx.dataDir), 0o700);

    await ctx.createStack().runner.recover();

    expect({
      parentHolders: await readArtifactHolders(ctx.db, parent.id),
      keys: ctx.readStoredKeys(),
    }).toStrictEqual({ parentHolders: ['imp:imp-a'], keys: [parent.id] });
  },
);

test('#holdArtifact holds an artifact for a holder', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const createdResult = await ctx.artifacts.createArtifact({
    kind: 'template',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'pin:owner',
  });

  const created = ctx.requireCreated(createdResult);

  const held = await ctx.artifacts.holdArtifact(created.id, { holder: 'imp:imp-a' });

  expect(held).toStrictEqual({ kind: 'held' });

  const holders = await readArtifactHolders(ctx.db, created.id);

  expect(holders).toStrictEqual(['imp:imp-a', 'pin:owner']);
});

test('#holdArtifact refuses an artifact that does not exist', async () => {
  const ctx = await setupTest();
  const held = await ctx.artifacts.holdArtifact('img-none', { holder: 'imp:imp-a' });

  expect(held).toStrictEqual({
    kind: 'refused',
    refusal: { code: 'ARTIFACT_MISSING', artifactId: 'img-none' },
  });
});

test.skipIf(IS_ROOT)('#holdArtifact refuses an artifact that is being removed', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const createdResult = await ctx.artifacts.createArtifact({
    kind: 'template',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
  });

  const created = ctx.requireCreated(createdResult);

  ctx.blockRemoval();

  await ctx.retention.reconcile(ctx.reconcilerContext).catch(() => null);

  const held = await ctx.artifacts.holdArtifact(created.id, { holder: 'imp:imp-a' });

  expect(held).toStrictEqual({
    kind: 'refused',
    refusal: { code: 'ARTIFACT_REMOVING', artifactId: created.id },
  });
});

test('#holdArtifact refuses a checkpoint that takes the sleep tag, and the tag stays', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const tag = { scope: { imp: 'imp-a' }, name: 'sleep' };

  const sleepResult = await ctx.artifacts.createArtifact({
    kind: 'sleep',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    tag,
  });

  const sleep = ctx.requireCreated(sleepResult);

  const checkpointResult = await ctx.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'imp:imp-a',
  });

  const checkpoint = ctx.requireCreated(checkpointResult);

  const held = await ctx.artifacts.holdArtifact(checkpoint.id, { tag });

  expect(held).toStrictEqual({
    kind: 'refused',
    refusal: { code: 'ARTIFACT_TAG_RESERVED', tag: { scope: 'imp:imp-a', name: 'sleep' } },
  });

  const tagged = await ctx.artifacts.readTagged(tag);

  expect(tagged).toStrictEqual(sleep);
});

test('#holdArtifact refuses a holder with no name', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const createdResult = await ctx.artifacts.createArtifact({
    kind: 'template',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'pin:owner',
  });

  const created = ctx.requireCreated(createdResult);

  const held = await ctx.artifacts.holdArtifact(created.id, { holder: 'pin:' });

  expect(held).toStrictEqual({
    kind: 'refused',
    refusal: { code: 'ARTIFACT_HOLDER_INVALID', holder: 'pin:' },
  });
});

test('#holdArtifact uses the transaction it is given, as #readTagged and #releaseArtifact do', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const tag = { scope: 'images' as const, name: 'ubuntu' };

  const createdResult = await ctx.artifacts.createArtifact({
    kind: 'image',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'pin:owner',
  });

  const created = ctx.requireCreated(createdResult);

  const inside = await withImpTransaction(ctx.db, async (trx) => {
    const held = await ctx.artifacts.holdArtifact(created.id, { tag }, trx);
    const tagged = await ctx.artifacts.readTagged(tag, trx);

    await ctx.artifacts.releaseArtifact(created.id, { holder: 'pin:owner' }, trx);

    return { held, tagged };
  });

  expect({
    inside,
    holders: await readArtifactHolders(ctx.db, created.id),
    tagged: await ctx.artifacts.readTagged(tag),
  }).toStrictEqual({
    inside: { held: { kind: 'held' }, tagged: created },
    holders: [],
    tagged: created,
  });
});

test('#holdArtifact and #releaseArtifact leave nothing behind when their transaction rolls back', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const createdResult = await ctx.artifacts.createArtifact({
    kind: 'template',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'pin:owner',
  });

  const created = ctx.requireCreated(createdResult);

  const rolledBack = withImpTransaction(ctx.db, async (trx) => {
    await ctx.artifacts.holdArtifact(created.id, { holder: 'imp:imp-a' }, trx);
    await ctx.artifacts.releaseArtifact(created.id, { holder: 'pin:owner' }, trx);

    throw new Error('roll back');
  });

  await expect(rolledBack).rejects.toThrow('roll back');

  const holders = await readArtifactHolders(ctx.db, created.id);

  expect(holders).toStrictEqual(['pin:owner']);
});

test('#releaseArtifact drops a hold and keeps the files', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const createdResult = await ctx.artifacts.createArtifact({
    kind: 'template',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'pin:owner',
  });

  const created = ctx.requireCreated(createdResult);

  await ctx.artifacts.releaseArtifact(created.id, { holder: 'pin:owner' });

  expect({
    holders: await readArtifactHolders(ctx.db, created.id),
    names: ctx.readStoredNames(created.id),
  }).toStrictEqual({ holders: [], names: ['disk.ext4'] });
});

test('#releaseArtifact drops a hold that is already gone with no effect', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const createdResult = await ctx.artifacts.createArtifact({
    kind: 'template',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'pin:owner',
  });

  const created = ctx.requireCreated(createdResult);

  await ctx.artifacts.releaseArtifact(created.id, { holder: 'pin:owner' });

  const release = ctx.artifacts.releaseArtifact(created.id, { holder: 'pin:owner' });

  await expect(release).resolves.toBeUndefined();
});

test('#readTagged finds the artifact a tag names', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const tag = { scope: 'boot' as const, name: 'default' };

  const createdResult = await ctx.artifacts.createArtifact({
    kind: 'boot-template',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    tag,
  });

  const created = ctx.requireCreated(createdResult);

  const tagged = await ctx.artifacts.readTagged(tag);

  expect(tagged).toStrictEqual(created);
});

test('#readTagged finds nothing for a tag that names nothing', async () => {
  const ctx = await setupTest();
  const tagged = await ctx.artifacts.readTagged({ scope: 'boot', name: 'other' });

  expect(tagged).toBeUndefined();
});
