import { expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { open, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createStreamRunner, runCommand } from '@impz/process-bun';
import { getErrorMessage } from '@impz/shared';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { toSettledResult, toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { ReceiveLimits } from '../../../core/drivers/disk/types';
import { readReadyFile } from '../../../core/files/read-ready-file';
import { buildRefused } from '../../../core/tables/refused';
import type { FilesID } from '../../../core/tables/types';
import { recoverSavedFilePaths } from '../../../impd/recover-saved-file-paths';
import { runChecked } from '../../../platform/process/run-checked';
import { createDiskResource } from '../../../test-utils/disk/create-disk-fixture';
import { readZfsTestPool } from '../../../test-utils/vm/read-zfs-test-pool';
import { runSavedCloneGrowthTrial } from '../../../test-utils/vm/run-saved-clone-growth-trial';
import { readArtifactState } from '../artifacts/read-artifact-state';
import { readLiveStorage } from '../read-live-storage';
import { writeChangedBlocks } from '../write-changed-blocks';
import { SEND_RECORD_BYTES } from './pick-send-begin-refusal';
import { createZfsBackend } from './zfs-backend';

async function setupTest() {
  const fixture = await createDiskResource('zfs');

  const stack = fixture.stack;
  const dataDir = fixture.resource.dataDir;
  const root = fixture.resource.root;

  invariant(root !== null);

  const runner = createStreamRunner();
  const clone: { prime?: (path: string) => Promise<void> } = {};
  const receive: { before?: (stage: string) => Promise<void> } = {};

  let lastReceive:
    | { quotaBytes: number; error: string | null; isReaderLocked: boolean }
    | undefined;

  const backend = createZfsBackend({
    dataDir,
    root,
    isUiomoveBugAllowed: true,
    run: runCommand,
    streams: {
      readFrom: runner.readFrom,
      writeTo: async (argv, input, options) => {
        const destination = argv.at(-1);

        invariant(destination !== undefined && destination.startsWith(`${root}/artifacts/new-`));

        const stage = dirname(destination);

        await receive.before?.(stage);

        const quota = await runChecked(
          ['zfs', 'get', '-Hp', '-o', 'value', 'quota', stage],
          {},
          runCommand,
        );

        const result = await toSettledResult(runner.writeTo(argv, input, options));

        lastReceive = {
          quotaBytes: Number(quota.trim()),
          error: result.status === 'rejected' ? getErrorMessage(result.reason) : null,
          isReaderLocked: input.locked,
        };

        if (result.status === 'rejected') {
          throw result.reason;
        }
      },
    },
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
    boundaries: { readDiskSpace: backend.readUsage },
  });

  const files = host.impd.files;
  const holds = host.impd.openHolds('native-transfer');
  const streams = files.streams;

  invariant(streams?.form === 'zfs');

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

  const readSend = async (id: FilesID) => {
    const sent = await streams.open(id);

    try {
      const chunks: Uint8Array[] = [];

      for await (const chunk of sent.body.output) {
        chunks.push(chunk);
      }

      return { wire: Buffer.concat(chunks), maxBytes: sent.maxBytes };
    } finally {
      sent.body.close();
    }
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

  const receiveDisk = (id: FilesID, output: ReadableStream<Uint8Array>, limits: ReceiveLimits) =>
    files.createFiles(
      { id, kind: 'image', hold: { holder: holds.buildHolder(id) }, roomBytes: 0 },
      async (paths) => {
        invariant(paths.receive);

        await paths.receive({ output, close: () => {} }, limits);
      },
    );

  return {
    host,
    stack,
    root,
    backend,
    files,
    clone,
    receive,
    readDisk,
    readInventory,
    readSend,
    writeDisk,
    receiveDisk,
    readReceive: () => lastReceive,
  };
}

test.skipIf(readZfsTestPool() === null).each([
  { layout: 'sparse', isSparse: true },
  { layout: 'dense incompressible', isSparse: false },
])('it publishes the same $layout disk by native ZFS send and by blocks', async (row) => {
  const source = await setupTest();
  const target = await setupTest();

  await runChecked(['zfs', 'set', 'compression=lz4', target.root], {}, runCommand);

  const diskBytes = 512 * 1024;
  const blockBytes = 16 * 1024;
  const disk = row.isSparse ? Buffer.alloc(diskBytes, 7) : randomBytes(diskBytes);
  const id = toTagged<FilesID>('f-native-source');
  const native = toTagged<FilesID>('f-native-target');
  const blocks = toTagged<FilesID>('f-block-target');

  if (row.isSparse) {
    disk.fill(0, blockBytes, diskBytes - blockBytes);
  }

  await source.writeDisk(id, disk, async (path) => {
    if (!row.isSparse) {
      await writeFile(path, disk);

      return;
    }

    await using sparse = await open(path, 'wx');

    const last = diskBytes - blockBytes;

    await sparse.truncate(diskBytes);
    await sparse.write(disk.subarray(0, blockBytes), 0, blockBytes, 0);
    await sparse.write(disk.subarray(last), 0, blockBytes, last);
  });

  const sent = await source.readSend(id);

  const output = new Blob([sent.wire]).stream();

  const received = await target.receiveDisk(native, output, { maxBytes: sent.maxBytes, diskBytes });
  const opened = await source.files.openFiles([id]);

  source.stack.defer(opened.close);

  const sourceDisk = opened.paths.get(id)?.disk;

  invariant(sourceDisk !== undefined);

  const copied = await target.writeDisk(blocks, disk, async (path) => {
    await writeFile(path, '');
    await writeChangedBlocks(sourceDisk, path);
  });

  invariant('id' in received && 'id' in copied, JSON.stringify({ received, copied }));

  const savedKeys = await target.backend.readArtifactKeys('saved-');
  const storage = await readLiveStorage(target.host.db);

  expect({
    fits: sent.wire.length <= sent.maxBytes,
    isShorterThanDisk: sent.wire.length < diskBytes,
    receiver: target.readReceive(),
    native: { id: received.id, diskBytes: received.diskBytes, holds: received.holds },
    blocks: { id: copied.id, diskBytes: copied.diskBytes, holds: copied.holds },
    stages: await target.backend.readArtifactKeys('new-'),
    saved: savedKeys.length,
    liveKeys: storage.artifactKeys,
  }).toStrictEqual({
    fits: true,
    isShorterThanDisk: row.isSparse,
    receiver: { quotaBytes: sent.maxBytes, error: null, isReaderLocked: false },
    native: { id: native, diskBytes, holds: [{ feature: 'native-transfer', key: native }] },
    blocks: { id: blocks, diskBytes, holds: [{ feature: 'native-transfer', key: blocks }] },
    stages: [],
    saved: 2,
    liveKeys: new Set(savedKeys),
  });

  const views = await target.files.openFiles([native, blocks]);

  try {
    for (const savedID of [native, blocks]) {
      const paths = views.paths.get(savedID);

      invariant(paths);

      const bytes = await readFile(paths.disk);

      expect(bytes).toStrictEqual(disk);
    }
  } finally {
    await views.close();
  }
});

test.skipIf(readZfsTestPool() === null).each([
  {
    reason: 'wire limit',
    shortensBound: true,
    lengthDelta: 0,
    message: /over the \d+-byte limit/u,
  },
  {
    reason: 'disk length',
    shortensBound: false,
    lengthDelta: 1,
    message: /rootfs\.ext4 is 262144 bytes long, where the move's disk is 262145/u,
  },
])('it rejects a real ZFS stream with a wrong $reason without leaving an arrival', async (row) => {
  const source = await setupTest();
  const target = await setupTest();

  const disk = randomBytes(256 * 1024);
  const id = toTagged<FilesID>('f-refusal-source');
  const targetID = toTagged<FilesID>('f-refusal-target');

  await source.writeDisk(id, disk);

  const sent = await source.readSend(id);
  const before = await target.readInventory();

  const chunks = [
    sent.wire.subarray(0, SEND_RECORD_BYTES),
    sent.wire.subarray(SEND_RECORD_BYTES),
  ].values();

  const output = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks.next();

      if (next.done === true) {
        controller.close();
      } else {
        controller.enqueue(next.value);
      }
    },
  });

  const maxBytes = row.shortensBound ? sent.wire.length - 1 : sent.maxBytes;

  await expect(
    target.receiveDisk(targetID, output, { maxBytes, diskBytes: disk.length + row.lengthDelta }),
  ).rejects.toThrow(row.message);

  expect({
    storage: await target.readInventory(),
    target: await readArtifactState(target.host.db, targetID),
    gate: target.host.impd.storageGate.countInFlight(),
    isWireLocked: output.locked,
  }).toStrictEqual({ storage: before, target: undefined, gate: 0, isWireLocked: false });
});

test.skipIf(readZfsTestPool() === null)(
  'it reports real ZFS receive quota exhaustion within the advertised wire bound',
  async () => {
    const ctx = await setupTest();

    const source = toTagged<FilesID>('f-quota-source');
    const target = toTagged<FilesID>('f-quota-target');
    const disk = randomBytes(4 * 1024 ** 2);
    const quotaBytes = 1024 ** 2;

    await ctx.writeDisk(source, disk);

    const sent = await ctx.readSend(source);
    const before = await ctx.readInventory();
    const roomBefore = await ctx.files.readDiskUse();

    let reservedBytes: number | undefined;

    ctx.receive.before = async (stage) => {
      await runChecked(['zfs', 'set', `quota=${String(quotaBytes)}`, stage], {}, runCommand);

      const room = await ctx.files.readDiskUse();

      reservedBytes = room.room.reservedBytes - roomBefore.room.reservedBytes;
    };

    const output = new Blob([sent.wire]).stream();

    const result = await ctx.receiveDisk(target, output, {
      maxBytes: sent.maxBytes,
      diskBytes: disk.length,
    });

    expect({
      result,
      withinWireBound: sent.wire.length < sent.maxBytes,
      reservedBytes,
      receiver: ctx.readReceive(),
      isWireLocked: output.locked,
      storage: await ctx.readInventory(),
      target: await readArtifactState(ctx.host.db, target),
      gate: ctx.host.impd.storageGate.countInFlight(),
    }).toStrictEqual({
      result: buildRefused('DISK_FULL', 'Not enough disk room to save f-quota-target.'),
      withinWireBound: true,
      reservedBytes: sent.maxBytes,
      receiver: {
        quotaBytes,
        error: expect.stringMatching(
          /Disk quota exceeded|No space left on device|out of space|space quota exceeded\./u,
        ),
        isReaderLocked: false,
      },
      isWireLocked: false,
      storage: before,
      target: undefined,
      gate: 0,
    });
  },
);

test.skipIf(readZfsTestPool() === null).each([
  { detail: 'credits new ZFS clone allocation', hasPrivateBaseline: false },
  { detail: 'refuses to credit pre-existing ZFS clone allocation', hasPrivateBaseline: true },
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
    ...(row.hasPrivateBaseline
      ? {
          primeClone: (write: (path: string) => Promise<void>) => {
            ctx.clone.prime = write;
          },
        }
      : {}),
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
