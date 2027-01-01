import { expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { open, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { runCommand } from '@impz/process-bun';
import { runChecked } from '@impz/shared/commands/run-checked';
import { openSharedDatabase } from '@impz/testing/stand-in/platform/open-shared-database';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { toTagged } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { run } from '@zgeoff/testing/process';
import invariant from 'tiny-invariant';
import { readArtifactState } from '../../../core/files/artifacts/read-artifact-state';
import { readLiveStorage } from '../../../core/files/read-live-storage';
import { readReadyFile } from '../../../core/files/read-ready-file';
import { buildRefused } from '../../../core/tables/refused';
import type { FilesID } from '../../../core/tables/types';
import { recoverSavedFilePaths } from '../../../impd/recover-saved-file-paths';
import { createDiskResource } from '../../../test-utils/drivers/create-disk-fixture';
import { createFixtureStorage } from '../../../test-utils/drivers/create-fixture-storage';
import { readZfsTestPool } from '../../../test-utils/vm/read-zfs-test-pool';
import { runSavedCloneGrowthTrial } from '../../../test-utils/vm/run-saved-clone-growth-trial';
import { applyDeltaStream } from '../apply-delta-stream';
import { streamDiskDelta } from '../stream-disk-delta';
import { writeChangedBlocks } from '../write-changed-blocks';
import { createZfsBackend } from './zfs-backend';

async function setupTest() {
  const fixture = await createDiskResource('zfs');

  const stack = fixture.stack;
  const dataDir = fixture.resource.dataDir;
  const root = fixture.resource.root;

  invariant(root !== null);

  const clone: { prime?: (path: string) => Promise<void> } = {};

  const backend = createZfsBackend({
    dataDir,
    root,
    isUiomoveBugAllowed: true,
    run: runCommand,
  });

  stack.defer(backend.stop);

  const host = await startTestImpd(stack, {
    dataDir,
    env: { IMP_DISK_RESERVE_GIB: '1', IMP_STORAGE_BACKEND: 'zfs', IMP_ZFS_ROOT: root },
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

    // the lane runs as root, so the files that it opens are real read-only mounts
    boundaries: { readDiskSpace: backend.readUsage, runCommand },
  });

  const files = host.impd.files;
  const holds = host.impd.openHolds('block-transfer');

  const readDisk = async (id: FilesID) => {
    const row = await readReadyFile(host.db, id);

    invariant(row);

    return backend.openPart(row.storage_key, 'disk');
  };

  const readInventory = async () => {
    await backend.waitForReclaim();

    const datasets = await runChecked(
      ['zfs', 'list', '-H', '-r', '-t', 'all', '-o', 'name', root],
      {},
      runCommand,
    );

    const mounted = await runChecked(['findmnt', '-rn', '-o', 'TARGET'], {}, runCommand);
    const live = await readLiveStorage(host.db);

    return {
      datasets,
      mounts: mounted
        .split('\n')
        .filter((path) => path.startsWith(`${dataDir}/`))
        .toSorted(),
      artifactKeys: live.artifactKeys,
    };
  };

  const writeDisk = (
    id: FilesID,
    disk: Buffer,
    write: (path: string) => Promise<void> = (path) => writeFile(path, disk),
  ) =>
    files.createFiles(
      { id, kind: 'image', hold: { holder: holds.buildHolder(id) }, roomBytes: disk.length },
      (paths) => write(paths.disk),
    );

  return {
    host,
    stack,
    root,
    backend,
    files,
    clone,
    readDisk,
    readInventory,
    writeDisk,
  };
}

test.skipIf(readZfsTestPool() === null).each([
  {
    layout: 'sparse',
    buildDisk: () => Buffer.alloc(512 * 1024, 7).fill(0, 16 * 1024, 496 * 1024),
    write: async (path: string, disk: Buffer) => {
      await using sparse = await open(path, 'wx');

      const blockBytes = 16 * 1024;
      const last = disk.length - blockBytes;

      await sparse.truncate(disk.length);
      await sparse.write(disk.subarray(0, blockBytes), 0, blockBytes, 0);
      await sparse.write(disk.subarray(last), 0, blockBytes, last);
    },
  },
  {
    layout: 'dense incompressible',
    buildDisk: () => randomBytes(512 * 1024),
    write: writeFile,
  },
  {
    layout: 'dense compressible',
    buildDisk: () => Buffer.alloc(512 * 1024, 7),
    write: writeFile,
  },
])('it publishes the same $layout disk by blocks on another pool root', async (row) => {
  const source = await setupTest();
  const target = await setupTest();

  await runChecked(['zfs', 'set', 'compression=lz4', target.root], {}, runCommand);

  const disk = row.buildDisk();
  const id = toTagged<FilesID>('f-block-source');
  const blocks = toTagged<FilesID>('f-block-target');

  await source.writeDisk(id, disk, (path) => row.write(path, disk));

  const opened = await source.files.openFiles([id]);

  source.stack.defer(opened.close);

  const sourceDisk = opened.paths.get(id)?.disk;

  invariant(sourceDisk !== undefined);

  const copied = await target.writeDisk(blocks, disk, async (path) => {
    await writeFile(path, '');
    await writeChangedBlocks(sourceDisk, path);
  });

  const savedKeys = await target.backend.readArtifactKeys('saved-');
  const storage = await readLiveStorage(target.host.db);
  const copiedPath = await target.readDisk(blocks);

  expect({
    copied,
    disk: await readFile(copiedPath),
    stages: await target.backend.readArtifactKeys('new-'),
    saved: savedKeys.length,
    liveKeys: storage.artifactKeys,
  }).toStrictEqual({
    copied: {
      id: blocks,
      kind: 'image',
      origin: null,
      wasPending: false,
      diskBytes: disk.length,
      memory: null,
      createdAtMs: expect.any(Number),
      digest: null,
      isMissing: false,
      holds: [{ feature: 'block-transfer', key: blocks }],
    },
    disk,
    stages: [],
    saved: 1,
    liveKeys: new Set(savedKeys),
  });
});

test.skipIf(readZfsTestPool() === null).each([
  {
    detail: 'credits new ZFS clone allocation',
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
    detail: 'refuses to credit pre-existing ZFS clone allocation',
    seedBytes: 64 * 1024,
    baselineWeight: 1 as const,
    allowedSameBlockCounts: [true],
    expected: {
      fitsWithDelta: false,
      granted: null,
      refusal: buildRefused('DISK_FULL', 'Not enough disk room to save f-growth-child.'),
      diskLengths: [],
    },
  },
])('it $detail when growing a clone reservation', async (row) => {
  const ctx = await setupTest();

  const [pool] = ctx.root.split('/');

  invariant(pool !== undefined);

  await runSavedCloneGrowthTrial({
    backend: ctx.backend,
    files: ctx.files,
    holds: ctx.host.impd.openHolds('clone-growth'),
    readDisk: ctx.readDisk,
    waitForAllocation: async () => {
      await runChecked(['zpool', 'sync', pool], {}, runCommand);
    },
    primeClone: (write) => {
      ctx.clone.prime = write;
    },
    seedBytes: row.seedBytes,
    baselineWeight: row.baselineWeight,
    allowedSameBlockCounts: row.allowedSameBlockCounts,
    expected: row.expected,
  });
});

// A rename that the kill cut lands without impd, which shows that it had begun.
test.skipIf(readZfsTestPool() === null).each([
  { cut: 'before-rename', left: { staged: 1, saved: 1 } },
  { cut: 'in-rename', left: { staged: 0, saved: 2 } },
  { cut: 'after-rename', left: { staged: 0, saved: 2 } },
])('it reclaims the files of a write killed at $cut and keeps the source', async (row) => {
  const fixture = await createDiskResource('zfs');

  const dataDir = fixture.resource.dataDir;
  const root = fixture.resource.root;

  invariant(root !== null);

  const backend = createFixtureStorage(fixture.resource);

  fixture.stack.defer(backend.stop);

  const child = await run(
    [
      process.execPath,
      join(import.meta.dir, '../../../test-utils/vm/run-saved-file-arrival-cut.ts'),
      dataDir,
      row.cut,
      root,
    ],
    { timeoutMs: 6000 },
  );

  expect(child.exitCode, child.stderr).toBe(137);

  await waitFor(async () => {
    const staged = await backend.readArtifactKeys('new-');
    const saved = await backend.readArtifactKeys('saved-');

    expect({ staged: staged.length, saved: saved.length }).toStrictEqual(row.left);
  });

  const host = await startTestImpd(fixture.stack, {
    dataDir,
    env: { IMP_STORAGE_BACKEND: 'zfs', IMP_ZFS_ROOT: root },
    openDatabase: (now) => openSharedDatabase(join(dataDir, 'arrival.sqlite'), now),
    createStorage: () => backend,
    boundaries: { readDiskSpace: backend.readUsage },
  });

  const sourceID = toTagged<FilesID>('f-source');

  const source = await readReadyFile(host.db, sourceID);

  invariant(source);

  const disk = await backend.openPart(source.storage_key, 'disk');
  const bytes = await readFile(disk, 'utf8');
  const live = await readLiveStorage(host.db);

  await backend.stop();

  const artifacts = `${root}/artifacts`;

  const listed = await runChecked(
    ['zfs', 'list', '-H', '-r', '-t', 'all', '-o', 'name', artifacts],
    {},
    runCommand,
  );

  expect({
    bytes,
    liveKeys: live.artifactKeys,
    target: await readArtifactState(host.db, 'f-cut'),
    datasets: listed.trim().split('\n').toSorted(),
  }).toStrictEqual({
    bytes: 'disk',
    liveKeys: new Set([source.storage_key]),
    target: undefined,
    datasets: [artifacts, `${artifacts}/${source.storage_key}`],
  });
});

test.skipIf(readZfsTestPool() === null)(
  'it keeps a busy warm read-only view across restart and reclaims it after close',
  async () => {
    const ctx = await setupTest();
    const before = await ctx.readInventory();

    const id = toTagged<FilesID>('f-warm-view');
    const holds = ctx.host.impd.openHolds('read-views');
    const hold = { holder: holds.buildHolder('warm') };

    const drive = new Bun.CryptoHasher('sha256').update('drive').digest('hex');

    await ctx.files.createFiles(
      {
        id,
        kind: 'checkpoint',
        hold,
        roomBytes: 64 * 1024,
        memory: {
          version: 1,
          host: {},
          guestLink: null,
          systemDrive: drive,
          diskPath: '/disk',
          pages: 'host',
          ramMib: 16,
          pluggedMib: null,
        },
      },
      async (paths) => {
        invariant(paths.memory !== null && paths.systemDrive !== null);

        await writeFile(paths.disk, 'disk');
        await writeFile(join(paths.memory, 'mem'), 'memory');
        await writeFile(join(paths.memory, 'vmstate'), 'state');
        await writeFile(paths.systemDrive, 'drive');
      },
    );

    const opened = await ctx.files.openFiles([id]);

    ctx.stack.defer(() => recoverSavedFilePaths(ctx.host.dataDir, runCommand));

    const paths = opened.paths.get(id);

    invariant(paths !== undefined && paths.memory !== null && paths.systemDrive !== null);

    const memory = join(paths.memory, 'mem');

    await expect(writeFile(paths.disk, 'overwrite')).rejects.toMatchObject({ code: 'EROFS' });
    await expect(writeFile(memory, 'overwrite')).rejects.toMatchObject({ code: 'EROFS' });

    await expect(writeFile(paths.systemDrive, 'overwrite')).rejects.toMatchObject({
      code: 'EROFS',
    });

    expect({
      memory: await readFile(memory, 'utf8'),
      drive: await readFile(paths.systemDrive, 'utf8'),
    }).toStrictEqual({ memory: 'memory', drive: 'drive' });

    const reader = await open(paths.disk, 'r');

    try {
      const dropped = await ctx.host.impd.tableCore.transact((trx) =>
        ctx.files.dropFiles(trx, hold, id),
      );

      expect(dropped).toBeUndefined();

      await expect(opened.close()).rejects.toThrow(/target is busy/u);

      const restarted = await ctx.host.restartImpd();
      const sweep = await restarted.files.sweep({ isDryRun: false, removesUnknown: false });
      const mount = await runCommand(['mountpoint', '-q', '--', paths.disk]);
      const kept = await restarted.files.listFiles({ id });

      expect({
        bytes: await reader.readFile('utf8'),
        mount: mount.exitCode,
        removed: sweep.removed,
      }).toStrictEqual({ bytes: 'disk', mount: 0, removed: [] });

      expect(kept.map((file) => ({ isMissing: file.isMissing, holds: file.holds }))).toStrictEqual([
        { isMissing: false, holds: [] },
      ]);
    } finally {
      await reader.close();
    }

    const recovered = await ctx.host.restartImpd();
    const sweep = await recovered.files.sweep({ isDryRun: false, removesUnknown: false });

    expect({
      removed: sweep.removed,
      target: await readArtifactState(ctx.host.db, id),
      views: await readdir(join(ctx.host.dataDir, 'saved-file-reads')),
      storage: await ctx.readInventory(),
    }).toStrictEqual({ removed: [id], target: undefined, views: [], storage: before });
  },
);

// A snapshot keeps the old blocks. Rewriting just one page still allocates a whole ZFS record.
test.skipIf(readZfsTestPool() === null)(
  'it takes no more new space on a zfs pool than the delta’s length when each 16 KiB record changed one page',
  async () => {
    const fixture = await createDiskResource('zfs');

    const root = fixture.resource.root;

    invariant(root !== null);

    await runChecked(['zfs', 'set', 'recordsize=16K', 'compression=off', root], {}, runCommand);

    const base = Buffer.alloc(8 * 1024 ** 2, 5);
    const changedRecord = Buffer.alloc(16 * 1024, 5).fill(8, 0, 4096);
    const current = Buffer.alloc(base.byteLength, changedRecord);
    const source = join(fixture.resource.directory, 'current');
    const target = join(fixture.resource.dataDir, 'working');
    const poolName = root.split('/')[0] ?? root;

    await writeFile(source, current);
    await writeFile(target, base);

    const records = await Array.fromAsync(streamDiskDelta(target, source));

    const deltaBytes = records.reduce((total, record) => total + record.byteLength, 0);

    await runChecked(['zpool', 'sync', poolName], {}, runCommand);
    await runChecked(['zfs', 'snapshot', `${root}@checkpoint`], {}, runCommand);

    await applyDeltaStream({
      delta: Readable.from(records),
      target,
      diskBytes: current.byteLength,
    });

    await runChecked(['zpool', 'sync', poolName], {}, runCommand);

    const replayed = await readFile(target);

    const written = await runChecked(
      ['zfs', 'get', '-Hp', '-o', 'value', 'written', root],
      {},
      runCommand,
    );

    expect(replayed.equals(current)).toBeTrue();
    expect(Number(written.trim())).toBeGreaterThan(0);
    expect(Number(written.trim())).toBeLessThanOrEqual(deltaBytes + 512 * 1024);
  },
);
