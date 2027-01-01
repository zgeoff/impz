import { expect, test } from 'bun:test';
import { rm } from 'node:fs/promises';
import { createImage } from '../../../services/images/storage/create-image';
import { buildMockNewImage } from '../../../test-utils/imps/build-mock-new-image';
import { createNamedImageArtifact } from '../../../test-utils/vm/create-named-image-artifact';
import { createTestArtifacts } from '../../../test-utils/vm/create-test-artifacts';
import { seedLegacyImageFiles } from '../../../test-utils/vm/seed-legacy-image-files';
import type { Artifact } from './types';

async function setupTest() {
  const ctx = await createTestArtifacts();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const files = {
    kind: 'image',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
  } as const;

  const createImageArtifact = async (name: string | null) => {
    const created = await (name === null
      ? ctx.artifacts.createArtifact({ ...files, holder: 'pin:keep' })
      : createNamedImageArtifact(ctx, { name, ref: null, files }));

    return ctx.requireCreated(created);
  };

  // the path of an artifact's disk file, from the backend that places it
  const readDiskPath = (artifact: Readonly<Pick<Artifact, 'storageKey'>>) =>
    ctx.storage.openPart(artifact.storageKey, 'disk');

  return { ...ctx, readDiskPath, createImageArtifact };
}

test('#checkFiles lists an image whose disk file is missing, with its name', async () => {
  const ctx = await setupTest();
  const image = await ctx.createImageArtifact('pv-base');
  const diskPath = await ctx.readDiskPath(image);

  await rm(diskPath);

  const files = await ctx.artifacts.checkFiles();

  expect(files).toStrictEqual({
    bad: [
      {
        id: image.id,
        kind: 'image',
        name: 'pv-base',
        parts: [{ part: 'disk', problem: 'missing' }],
      },
    ],
    badCount: 1,
  });
});

test('#checkFiles lists no artifact while every disk file is there', async () => {
  const ctx = await setupTest();

  await ctx.createImageArtifact('pv-base');

  const outcome = await ctx.artifacts.checkFiles();

  expect(outcome).toStrictEqual({ bad: [], badCount: 0 });
});

test('#checkFiles names a checkpoint by its label and an untagged image by null', async () => {
  const ctx = await setupTest();

  const created = await ctx.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    tag: { scope: { imp: 'imp-a' }, name: 'before-upgrade' },
    holder: 'imp:imp-a',
  });

  const checkpoint = ctx.requireCreated(created);

  const untagged = await ctx.createImageArtifact(null);
  const checkpointDisk = await ctx.readDiskPath(checkpoint);
  const untaggedDisk = await ctx.readDiskPath(untagged);

  await rm(checkpointDisk);
  await rm(untaggedDisk);

  const files = await ctx.artifacts.checkFiles();

  expect(files.bad.map((bad) => [bad.kind, bad.name])).toStrictEqual([
    ['checkpoint', 'before-upgrade'],
    ['image', null],
  ]);
});

test('#checkFiles lists a migrated image whose disk is gone from the old layout', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'kept', digest: 'sha256:aa' }));

  const lost = await createImage(ctx.db, buildMockNewImage({ name: 'lost', digest: 'sha256:bb' }));

  seedLegacyImageFiles(ctx.dataDir, 'sha256:aa');

  const files = await ctx.artifacts.checkFiles();

  expect(files).toStrictEqual({
    bad: [
      { id: lost.id, kind: 'image', name: 'lost', parts: [{ part: 'disk', problem: 'missing' }] },
    ],
    badCount: 1,
  });
});

test('#checkFiles drops an artifact that left ready while its files were checked', async () => {
  const ctx = await setupTest();
  const image = await ctx.createImageArtifact(null);

  // retention marks the row `removing` as the stat runs, and the files are gone by then
  const stack = ctx.createStack({
    storage: {
      ...ctx.storage,
      readPartState: async () => {
        await ctx.artifacts.releaseArtifact(image.id, { holder: 'pin:keep' });
        await ctx.refusedRetention.reconcile(ctx.reconcilerContext).catch(() => null);

        return 'missing';
      },
    },
  });

  const files = await stack.artifacts.checkFiles();

  expect(files).toStrictEqual({ bad: [], badCount: 0 });
});

test('#checkFiles checks the disk alone for a row that lists memory beside it', async () => {
  const ctx = await setupTest();
  const image = await ctx.createImageArtifact('pv-base');

  await ctx.db
    .updateTable('artifacts')
    .set({ parts: JSON.stringify(['disk', 'mem']) })
    .where('id', '=', image.id)
    .execute();

  const outcome = await ctx.artifacts.checkFiles();

  expect(outcome).toStrictEqual({ bad: [], badCount: 0 });
});

test('#checkFiles skips a row that lists no disk', async () => {
  const ctx = await setupTest();
  const image = await ctx.createImageArtifact('pv-base');
  const diskPath = await ctx.readDiskPath(image);

  await rm(diskPath);

  await ctx.db
    .updateTable('artifacts')
    .set({ parts: JSON.stringify(['mem']) })
    .where('id', '=', image.id)
    .execute();

  const outcome = await ctx.artifacts.checkFiles();

  expect(outcome).toStrictEqual({ bad: [], badCount: 0 });
});

test('#checkFiles skips an artifact that is being removed', async () => {
  const ctx = await setupTest();
  const removing = await ctx.seed.removingArtifact();
  const diskPath = await ctx.readDiskPath(removing);

  await rm(diskPath);

  const outcome = await ctx.artifacts.checkFiles();

  expect(outcome).toStrictEqual({ bad: [], badCount: 0 });
});

test('#checkFiles lists the oldest 50 bad artifacts and counts them all', async () => {
  const ctx = await setupTest();

  const total = 52;

  for (let index = 0; index < total; index += 1) {
    await createImage(
      ctx.db,
      buildMockNewImage({
        name: `img-${String(index).padStart(3, '0')}`,
        digest: `sha256:${String(index)}`,
      }),
      1000 + index,
    );
  }

  const files = await ctx.artifacts.checkFiles();

  expect({
    count: files.badCount,
    listed: files.bad.length,
    first: files.bad[0]?.name,
    last: files.bad.at(-1)?.name,
  }).toStrictEqual({ count: total, listed: 50, first: 'img-000', last: 'img-049' });
});

test('#checkFiles stats the disks of several artifacts at once', async () => {
  const ctx = await setupTest();

  const stats = { open: 0, mostOpen: 0 };

  for (const name of ['img-a', 'img-b', 'img-c']) {
    await createImage(ctx.db, buildMockNewImage({ name, digest: `sha256:${name}` }));
  }

  const stack = ctx.createStack({
    storage: {
      ...ctx.storage,
      readPartState: async () => {
        stats.open += 1;
        stats.mostOpen = Math.max(stats.mostOpen, stats.open);

        await Promise.resolve();

        stats.open -= 1;

        return 'present';
      },
    },
  });

  const files = await stack.artifacts.checkFiles();

  expect({ files, isOverlapped: stats.mostOpen > 1 }).toStrictEqual({
    files: { bad: [], badCount: 0 },
    isOverlapped: true,
  });
});

test('#checkFiles fails when the artifacts table cannot be read', async () => {
  const ctx = await setupTest();

  await ctx.db.schema.dropTable('artifacts').execute();

  await expect(ctx.artifacts.checkFiles()).rejects.toThrow();
});
