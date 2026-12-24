import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildImpPaths } from './build-imp-paths';
import { createXfsDiskStages } from './create-xfs-disk-stages';

async function setupTest() {
  const dataDir = await mkdtemp(join(tmpdir(), 'xfs-disk-stages-'));

  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

  const paths = buildImpPaths(dataDir, 'imp-1');
  const flushed: string[] = [];

  mkdirSync(dirname(paths.disk), { recursive: true });
  writeFileSync(paths.disk, 'the old disk');
  writeFileSync(join(dataDir, 'cp-1'), 'the checkpoint');

  return {
    disk: paths.disk,
    flushed,
    listFiles: () => readdirSync(dirname(paths.disk)).toSorted(),
    stages: createXfsDiskStages({
      cloneFile: (source, target) => copyFile(source, target),
      resolveImpPaths: (impId) => buildImpPaths(dataDir, impId),
      resolveKeyFile: (key) => join(dataDir, key),
      flushToDisk: (files) => {
        flushed.push(...files);
      },
    }),
  };
}

test('it leaves the disk alone until the commit', async () => {
  const ctx = await setupTest();

  await ctx.stages.writeDiskStage('imp-1', 'op-1', 'cp-1');

  expect({ disk: readFileSync(ctx.disk, 'utf8'), files: ctx.listFiles() }).toStrictEqual({
    disk: 'the old disk',
    files: ['disk.ext4', 'restore-op-1.ext4'],
  });
});

test('it puts the stage in the place of the disk, and says so again on a rerun', async () => {
  const ctx = await setupTest();

  await ctx.stages.writeDiskStage('imp-1', 'op-1', 'cp-1');

  const swap = await ctx.stages.commitDiskStage('imp-1', 'op-1');
  const again = await ctx.stages.commitDiskStage('imp-1', 'op-1');

  expect({ swap, again, disk: readFileSync(ctx.disk, 'utf8') }).toStrictEqual({
    swap: { kind: 'swapped', diskBytes: 14 },
    again: { kind: 'swapped', diskBytes: 14 },
    disk: 'the checkpoint',
  });
});

test('it cannot settle a swap that finds neither the disk nor its stage', async () => {
  const ctx = await setupTest();

  rmSync(ctx.disk);

  const swap = await ctx.stages.commitDiskStage('imp-1', 'op-1');

  expect(swap).toStrictEqual({ kind: 'unsettled', why: expect.any(String) });
});

test('it says that the disk is unchanged when the rename fails with both files in place', async () => {
  const ctx = await setupTest();

  await ctx.stages.writeDiskStage('imp-1', 'op-1', 'cp-1');

  // a file cannot take the place of a folder
  rmSync(ctx.disk);
  mkdirSync(ctx.disk);

  const swap = await ctx.stages.commitDiskStage('imp-1', 'op-1');

  expect(swap).toStrictEqual({ kind: 'unchanged', why: expect.any(String) });
});

test('it removes a stage, and removes nothing on a rerun', async () => {
  const ctx = await setupTest();

  await ctx.stages.writeDiskStage('imp-1', 'op-1', 'cp-1');
  await ctx.stages.removeDiskStage('imp-1', 'op-1');
  await ctx.stages.removeDiskStage('imp-1', 'op-1');

  expect({ files: ctx.listFiles(), hasDisk: existsSync(ctx.disk) }).toStrictEqual({
    files: ['disk.ext4'],
    hasDisk: true,
  });
});
