import { expect, test } from 'bun:test';
import { open, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { readReadyFile } from '../core/files/read-ready-file';
import { buildRefused } from '../core/tables/refused';
import type { FilesID } from '../core/tables/types';
import { createDiskResource } from '../test-utils/drivers/create-disk-fixture';
import { createFixtureStorage } from '../test-utils/drivers/create-fixture-storage';
import { runSavedCloneGrowthTrial } from '../test-utils/vm/run-saved-clone-growth-trial';
import { EXTENT_FLAGS, readExtents, readSyncedExtentBatch } from '../vm/storage/read-extents';
import { writeChangedBlocks } from '../vm/storage/write-changed-blocks';

async function setupTest() {
  const fixture = await createDiskResource('xfs');

  const directory = fixture.resource.dataDir;
  const backend = createFixtureStorage(fixture.resource);
  const clone: { prime?: (path: string) => Promise<void> } = {};

  const host = await startTestImpd(fixture.stack, {
    dataDir: directory,
    env: { IMP_DISK_RESERVE_GIB: '1' },
    createStorage: () => ({
      ...backend,
      openArtifactTree: async (key, base) => {
        const tree = await backend.openArtifactTree(key, base);

        if (base !== undefined) {
          await clone.prime?.(join(tree, 'rootfs.ext4'));
        }

        return tree;
      },
    }),
    boundaries: { readDiskSpace: backend.readUsage },
  });

  const readDisk = async (id: FilesID) => {
    const saved = await readReadyFile(host.db, id);

    invariant(saved);

    return backend.openPart(saved.storage_key, 'disk');
  };

  return { host, readDisk, directory, backend, clone };
}

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it publishes changed blocks on real XFS and keeps the saved base intact',
  async () => {
    const ctx = await setupTest();

    const files = ctx.host.impd.files;
    const holds = ctx.host.impd.openHolds('block-copy');
    const base = toTagged<FilesID>('f-block-base');
    const target = toTagged<FilesID>('f-block-target');
    const diskBytes = 4 * 1024 ** 2;
    const blockBytes = 16 * 1024;

    const writeSparseDisk = async (path: string, offset: number, value: number) => {
      await using disk = await open(path, 'wx');

      await disk.truncate(diskBytes);
      await disk.write(Buffer.alloc(blockBytes, 1), 0, blockBytes, 0);
      await disk.write(Buffer.alloc(blockBytes, value), 0, blockBytes, offset);
      await disk.sync();
    };

    await files.createFiles(
      {
        id: base,
        kind: 'image',
        hold: { holder: holds.buildHolder('base') },
        roomBytes: diskBytes,
      },
      (paths) => writeSparseDisk(paths.disk, 1024 ** 2, 2),
    );

    const basePath = await ctx.readDisk(base);
    const original = await readFile(basePath);

    const sourcePath = join(ctx.directory, 'block-source');

    await writeSparseDisk(sourcePath, 3 * 1024 ** 2, 3);

    let writtenBytes = 0;

    const copied = await files.createFiles(
      {
        id: target,
        base,
        kind: 'image',
        hold: { holder: holds.buildHolder('target') },
        roomBytes: diskBytes,
      },
      async (paths) => {
        writtenBytes = await writeChangedBlocks(sourcePath, paths.disk);
      },
    );

    invariant('id' in copied, JSON.stringify(copied));

    const targetPath = await ctx.readDisk(target);
    const targetInfo = await stat(targetPath);
    const targetDisk = await readFile(targetPath);
    const sourceDisk = await readFile(sourcePath);
    const baseDisk = await readFile(basePath);

    const deadlineMs = Date.now() + 2000;

    const baseMap = await readExtents(basePath, deadlineMs, Date.now, readSyncedExtentBatch);
    const targetMap = await readExtents(targetPath, deadlineMs, Date.now, readSyncedExtentBatch);

    const baseExtent = baseMap.extents.find((extent) => extent.logical === 0);
    const targetExtent = targetMap.extents.find((extent) => extent.logical === 0);

    invariant(baseExtent && targetExtent);

    expect({
      changedBytes: writtenBytes,
      length: targetInfo.size,
      isSparse: targetInfo.blocks * 512 < diskBytes,
      hasSourceBytes: targetDisk.equals(sourceDisk),
      hasBaseBytes: baseDisk.equals(original),
      holds: copied.holds,
      keptSharedExtent:
        baseMap.isComplete &&
        targetMap.isComplete &&
        baseExtent.physical === targetExtent.physical &&
        targetExtent.length >= blockBytes &&
        (targetExtent.flags & EXTENT_FLAGS.shared) !== 0,
    }).toStrictEqual({
      changedBytes: 2 * blockBytes,
      length: diskBytes,
      isSparse: true,
      hasSourceBytes: true,
      hasBaseBytes: true,
      holds: [{ feature: 'block-copy', key: 'target' }],
      keptSharedExtent: true,
    });
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined).each([
  {
    detail: 'credits new private XFS extents',
    seedBytes: 0,
    baselineWeight: 0 as const,
    allowedSameBlockCounts: [true],
    expected: {
      fitsWithDelta: true,
      granted: true,
      refusal: null,
      diskLengths: [256 * 1024],
    },
  },
  {
    detail: 'refuses to credit pre-existing private XFS extents',
    seedBytes: 64 * 1024,
    baselineWeight: 1 as const,
    allowedSameBlockCounts: [true, false],
    expected: {
      fitsWithDelta: false,
      granted: null,
      refusal: buildRefused('DISK_FULL', 'Not enough disk room to save f-growth-child.'),
      diskLengths: [],
    },
  },
])('it $detail when growing a clone reservation', async (row) => {
  const ctx = await setupTest();

  await runSavedCloneGrowthTrial({
    backend: ctx.backend,
    files: ctx.host.impd.files,
    holds: ctx.host.impd.openHolds('clone-growth'),
    readDisk: ctx.readDisk,
    waitForAllocation: () => Promise.resolve(),
    primeClone: (write) => {
      ctx.clone.prime = write;
    },
    seedBytes: row.seedBytes,
    baselineWeight: row.baselineWeight,
    allowedSameBlockCounts: row.allowedSameBlockCounts,
    expected: row.expected,
  });
});
