import { Database } from 'bun:sqlite';
import { expect, onTestFinished, test } from 'bun:test';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStreamRunner, runCommand } from '@impz/process-bun';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { toSettledResult, toTagged } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { buildArtifactManifest } from '../core/files/artifacts/build-artifact-manifest';
import { readLiveStorage } from '../core/files/read-live-storage';
import { buildRefused, isRefused } from '../core/tables/refused';
import type { FilesID } from '../core/tables/types';
import { writeMoveTicket } from '../platform/db/read-move-ticket';
import { buildExitError } from '../platform/process/build-exit-error';
import { buildMockMoveTicketRow } from '../test-utils/imp-ops/build-mock-move-ticket-row';
import { buildMockSendBegin } from '../test-utils/vm/build-mock-send-begin';
import { buildStubZfs } from '../test-utils/vm/build-stub-zfs';
import { buildStubZfsStorage } from '../test-utils/vm/build-stub-zfs-storage';
import { seedLegacyNativeArtifact } from '../test-utils/vm/seed-legacy-native-artifact';
import { createXfsBackend } from '../vm/storage/create-xfs-backend';
import { EXTENT_FLAGS } from '../vm/storage/read-extents';
import { createZfsBackend } from '../vm/storage/zfs/zfs-backend';
import { openHostDatabase } from './open-host-database';

async function setupTest(
  options: TestImpdOptions = {},
  inspectCommand?: (argv: readonly string[]) => Promise<void>,
) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const host = await startTestImpd(stack, {
    ...options,
    boundaries: {
      ...options.boundaries,
      runCommand: async (argv, settings) => {
        await inspectCommand?.(argv);

        const [command, action, source, target] = argv;

        if (command === 'mount' && action === '--bind') {
          invariant(source !== undefined && target !== undefined);

          await cp(source, target, { recursive: true });

          return { exitCode: 0, stdout: '', stderr: '' };
        }

        if (command === 'mount' || command === 'umount') {
          return { exitCode: 0, stdout: '', stderr: '' };
        }

        const run = options.boundaries?.runCommand ?? runCommand;

        return run(argv, settings);
      },
    },
  });

  const readDiskPath = async (id: string): Promise<string> => {
    const row = await host.db
      .selectFrom('artifacts')
      .select('storage_key')
      .where('id', '=', id)
      .executeTakeFirstOrThrow();

    return host.impd.storage.openPart(row.storage_key, 'disk');
  };

  return Object.assign(host, { stack, readDiskPath });
}

test('it reads no disk in use on a host whose first imps are on their way', async () => {
  const ctx = await setupTest();

  await writeMoveTicket(ctx.db, buildMockMoveTicketRow({ kind: 'set', checkpoints: 2 }));

  const use = await ctx.impd.files.readDiskUse();

  expect(use.imps).toStrictEqual({ byImp: new Map(), isPartial: false });
});

test('it keeps a warm arrival’s older drive when no live imp uses it', async () => {
  const ctx = await setupTest();

  const digest = new Bun.CryptoHasher('sha256').update('older drive').digest('hex');

  const identity = ctx.createSystemDrive(digest, 'older drive');
  const id = toTagged<FilesID>('f-warm-review');
  const holds = ctx.impd.openHolds('review-files');

  await ctx.impd.files.createFiles(
    {
      id,
      kind: 'checkpoint',
      hold: { holder: holds.buildHolder('warm') },
      roomBytes: 4096,
      memory: {
        version: 1,
        host: {},
        guestLink: null,
        systemDrive: digest,
        diskPath: '/disk',
        pages: 'host',
        ramMib: 16,
        pluggedMib: null,
      },
    },
    async (paths) => {
      invariant(paths.memory !== null);

      await writeFile(paths.disk, 'disk');
      await writeFile(join(paths.memory, 'mem'), 'memory');
      await writeFile(join(paths.memory, 'vmstate'), 'state');
    },
  );

  const restarted = await ctx.restartImpd();
  const opened = await restarted.files.openFiles([id]);

  ctx.stack.defer(opened.close);

  const drive = opened.paths.get(id)?.systemDrive;

  invariant(drive !== undefined && drive !== null);

  const cached = await Bun.file(identity.systemDrivePath).exists();

  expect({ bytes: await readFile(drive, 'utf8'), cached }).toStrictEqual({
    bytes: 'older drive',
    cached: true,
  });
});

test('it strips inherited memory from a disk-only zfs clone before sending it', async () => {
  const zfs = buildStubZfsStorage('tank/review');

  const ctx = await setupTest({
    env: { IMP_STORAGE_BACKEND: 'zfs', IMP_ZFS_ROOT: 'tank/review' },
    createStorage: zfs.createStorage,
  });

  const scope = ctx.impd.openHolds('review-files');
  const hold = { holder: scope.buildHolder('clone') };
  const base = toTagged<FilesID>('f-warm-base');
  const child = toTagged<FilesID>('f-disk-child');

  const drive = new Bun.CryptoHasher('sha256').update('drive').digest('hex');

  await ctx.impd.files.createFiles(
    {
      id: base,
      kind: 'checkpoint',
      hold,
      roomBytes: 4096,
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
      await writeFile(join(paths.memory, 'mem.touched'), 'touched pages');
    },
  );

  await ctx.impd.files.createFiles(
    { id: child, base, kind: 'image', hold, roomBytes: 4096 },
    (paths) => writeFile(paths.disk, 'child'),
  );

  const streams = ctx.impd.files.streams;

  invariant(streams);

  const sent = await streams.open(child);

  const received = await ctx.impd.files.createFiles(
    { kind: 'image', hold, roomBytes: 0 },
    async (paths) => {
      invariant(paths.receive);

      await paths.receive(sent.body, { maxBytes: sent.maxBytes, diskBytes: 5 });
    },
  );

  expect(received).toMatchObject({ diskBytes: 5, memory: null });
});

test('it never removes a disk a legacy writer published at the same logical ID', async () => {
  const ctx = await setupTest();

  const id = toTagged<FilesID>('img-competing-writer');
  const owner = ctx.impd.openHolds('review-files');
  const refusal = buildRefused('TEST_REFUSED', 'Refused.');

  const result = await ctx.impd.files.createFiles(
    { id, kind: 'image', hold: { holder: owner.buildHolder('collision') }, roomBytes: 4096 },
    async (paths) => {
      await writeFile(paths.disk, 'new arrival');

      await ctx.impd.storage.writeArtifactTree('legacy-stage', (directory) =>
        writeFile(join(directory, 'rootfs.ext4'), 'legacy disk'),
      );

      const arrival = await ctx.db
        .selectFrom('artifact_arrivals')
        .select('storage_key')
        .where('id', '=', id)
        .executeTakeFirstOrThrow();

      await expect(
        ctx.impd.storage.renameArtifact('legacy-stage', arrival.storage_key),
      ).rejects.toThrow('reserved for its saved-file arrival');

      await ctx.impd.storage.renameArtifact('legacy-stage', id);
    },
    () => Promise.resolve(refusal),
  );

  const disk = await ctx.impd.storage.openPart(id, 'disk');

  expect({ result, disk: await readFile(disk, 'utf8') }).toStrictEqual({
    result: refusal,
    disk: 'legacy disk',
  });
});

test('it starts with an arrival still journaled when cleanup fails again', async () => {
  let failsRemoval = true;

  const ctx = await setupTest({
    createStorage: (dataDir) => {
      const backend = createXfsBackend({ dataDir, run: runCommand, now: () => 0 });

      return {
        ...backend,
        removeArtifact: async (key) => {
          if (failsRemoval && key.startsWith('new-')) {
            throw new Error('stage busy');
          }

          await backend.removeArtifact(key);
        },
      };
    },
  });

  const id = toTagged<FilesID>('f-busy-review');
  const owner = ctx.impd.openHolds('review-files');

  await expect(
    ctx.impd.files.createFiles(
      { id, kind: 'image', hold: { holder: owner.buildHolder('busy') }, roomBytes: 4096 },
      (paths) => writeFile(paths.disk, 'disk'),
      () => Promise.resolve(buildRefused('TEST_REFUSED', 'Refused.')),
    ),
  ).rejects.toThrow('stage busy');

  const restarted = await ctx.restartImpd();
  const kept = await restarted.db.selectFrom('artifact_arrivals').select('id').execute();
  const stages = await restarted.storage.readArtifactKeys('new-');

  failsRemoval = false;

  const swept = await restarted.files.sweep({ isDryRun: false, removesUnknown: false });

  expect({ kept, stages, swept }).toStrictEqual({
    kept: [{ id }],
    stages: [expect.any(String)],
    swept: { removed: [id], kept: [] },
  });
});

test('it starts and clears unrelated read views when one stale mount is busy', async () => {
  const ctx = await setupTest(
    {
      boundaries: {
        runCommand: (argv, settings) => {
          if (argv[0] === 'mountpoint' && argv.at(-1)?.includes('/read-busy/') === true) {
            return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
          }

          return runCommand(argv, settings);
        },
      },
    },
    (argv) => {
      if (argv[0] === 'umount' && argv[1]?.includes('/read-busy/') === true) {
        throw new Error('view busy');
      }

      return Promise.resolve();
    },
  );

  const root = join(ctx.dataDir, 'saved-file-reads');

  await mkdir(join(root, 'read-busy'), { recursive: true });
  await mkdir(join(root, 'read-free'), { recursive: true });
  await writeFile(join(root, 'read-busy', 'disk'), 'placeholder');
  await writeFile(join(root, 'read-free', 'disk'), 'placeholder');

  await ctx.restartImpd();

  const views = await readdir(root);

  expect(views).toStrictEqual(['read-busy']);
});

test('it allows a native send to exceed the zfs dry-run estimate', async () => {
  const zfs = buildStubZfsStorage('tank/review');

  const ctx = await setupTest({
    env: { IMP_STORAGE_BACKEND: 'zfs', IMP_ZFS_ROOT: 'tank/review' },
    createStorage: (dataDir) => {
      const backend = zfs.createStorage(dataDir);

      invariant(backend.streams);

      return {
        ...backend,
        streams: { ...backend.streams, estimateArtifact: () => Promise.resolve(312) },
      };
    },
  });

  const id = toTagged<FilesID>('f-small-estimate');
  const owner = ctx.impd.openHolds('review-files');

  await ctx.impd.files.createFiles(
    { id, kind: 'image', hold: { holder: owner.buildHolder('estimate') }, roomBytes: 4096 },
    (paths) => writeFile(paths.disk, 'disk'),
  );

  const streams = ctx.impd.files.streams;

  invariant(streams);

  const sent = await streams.open(id);

  let sentBytes = 0;

  for await (const chunk of sent.body.output) {
    sentBytes += chunk.byteLength;
  }

  expect({
    sent: sentBytes > 312,
    bounded: sentBytes <= sent.maxBytes,
    advertisedBytes: sent.maxBytes,
  }).toStrictEqual({
    sent: true,
    bounded: true,
    advertisedBytes: Math.ceil(312 * 1.1) + 64 * 1024 ** 2,
  });
});

test('it releases the arrival and reservation when a stalled native sender is canceled', async () => {
  const zfs = buildStubZfsStorage('tank/review');

  const ctx = await setupTest({
    env: { IMP_STORAGE_BACKEND: 'zfs', IMP_ZFS_ROOT: 'tank/review' },
    createStorage: zfs.createStorage,
  });

  const id = toTagged<FilesID>('f-interrupted-header');
  const owner = ctx.impd.openHolds('review-files');
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const controller = new AbortController();

  const limits = { maxBytes: 4096, diskBytes: 4, signal: controller.signal };

  const receiving = ctx.impd.files.createFiles(
    { id, kind: 'image', hold: { holder: owner.buildHolder('stalled') }, roomBytes: 0 },
    async (paths) => {
      invariant(paths.receive);

      await paths.receive(
        {
          output: {
            async *[Symbol.asyncIterator]() {
              yield Uint8Array.of(1);
              reached.resolve();

              await release.promise;
            },
          },
          close: () => {
            release.resolve();
          },
        },
        limits,
      );
    },
  );

  const result = toSettledResult(receiving);

  ctx.stack.defer(async () => {
    release.resolve();

    await result;
  });

  await reached.promise;

  controller.abort(new Error('sender disconnected'));

  const outcome = await waitFor(() => result, { timeoutMs: 500 });

  expect({
    outcome,
    stages: await ctx.impd.storage.readArtifactKeys('new-'),
    arrivals: await ctx.impd.db.selectFrom('artifact_arrivals').select('id').execute(),
  }).toStrictEqual({
    outcome: {
      status: 'rejected',
      reason: expect.objectContaining({ message: 'sender disconnected' }),
    },
    stages: [],
    arrivals: [],
  });
});

test('it releases native receive storage when the subprocess stops reading', async () => {
  const runner = createStreamRunner();
  const started = Promise.withResolvers<void>();

  const ctx = await setupTest({
    env: { IMP_STORAGE_BACKEND: 'zfs', IMP_ZFS_ROOT: 'tank/review' },
    createStorage: (dataDir) => {
      const root = 'tank/review';
      const zfs = buildStubZfs({ root, rootDir: dataDir });

      return createZfsBackend({
        dataDir,
        root,
        run: zfs.run,
        readMounts: zfs.readMounts,
        readModuleVersion: () => '2.4.4',
        streams: {
          ...zfs.streams,
          writeTo: (_argv, _input, options) => {
            const blocked = new Blob([new Uint8Array(1024 * 1024)]).stream();

            started.resolve();

            return runner.writeTo(['sleep', '1'], blocked, options);
          },
        },
      });
    },
  });

  const id = toTagged<FilesID>('f-interrupted-recv');
  const hold = { holder: ctx.impd.openHolds('review-files').buildHolder('recv') };

  const controller = new AbortController();
  const stream = new Blob([buildMockSendBegin()]).stream();

  const receiving = toSettledResult(
    ctx.impd.files.createFiles({ id, kind: 'image', hold, roomBytes: 0 }, async (paths) => {
      invariant(paths.receive);

      await paths.receive(
        { output: stream, close: () => {} },
        { maxBytes: 2 * 1024 ** 2, diskBytes: 4, signal: controller.signal },
      );
    }),
  );

  ctx.stack.defer(async () => {
    await receiving;
  });

  await started.promise;

  controller.abort(new Error('disk receiver canceled'));

  const result = await waitFor(() => receiving, { timeoutMs: 500 });

  expect({
    result,
    stages: await ctx.impd.storage.readArtifactKeys('new-'),
  }).toStrictEqual({
    result: {
      status: 'rejected',
      reason: expect.objectContaining({ message: 'disk receiver canceled' }),
    },
    stages: [],
  });
});

test('it fetches the Files digest of a legacy disk with extra manifest metadata', async () => {
  const ctx = await setupTest();

  await ctx.impd.storage.createImpDisk('legacy-source', { kind: 'empty' });

  await writeFile(ctx.impd.storage.resolveImpPaths('legacy-source').disk, 'disk');

  const legacy = await ctx.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: null,
    source: { kind: 'imp-disk', impId: 'legacy-source' },
    meta: { diskBytes: 4 },
    holder: 'pin:legacy',
  });

  invariant(legacy.kind === 'created');

  const id = toTagged<FilesID>(legacy.artifact.id);

  const [sealed] = await ctx.impd.files.sealFiles([id], new AbortController().signal);

  const holder = ctx.impd.openHolds('review-files').buildHolder('fetch');

  invariant(sealed?.digest !== null && sealed?.digest !== undefined);

  const fetched = await ctx.impd.files.createFiles(
    { kind: 'checkpoint', hold: { holder }, digest: sealed.digest, roomBytes: 4096 },
    (paths) => writeFile(paths.disk, 'disk'),
  );

  expect(fetched).toMatchObject({ digest: sealed.digest, diskBytes: 4 });
});

test('it seals a checkpoint that states its disk size with the digest of one that does not', async () => {
  const ctx = await setupTest();

  const holds = ctx.impd.openHolds('review-files');

  const plain = await ctx.impd.files.createFiles(
    { kind: 'checkpoint', hold: { holder: holds.buildHolder('plain') }, roomBytes: 4096 },
    (paths) => writeFile(paths.disk, 'disk'),
  );

  const sized = await ctx.impd.files.createFiles(
    {
      kind: 'checkpoint',
      hold: { holder: holds.buildHolder('sized') },
      roomBytes: 4096,
      diskBytes: 4,
    },
    (paths) => writeFile(paths.disk, 'disk'),
  );

  invariant(!isRefused(plain) && !isRefused(sized));

  const sealed = await ctx.impd.files.sealFiles([plain.id, sized.id], new AbortController().signal);

  expect([...new Set(sealed.map((files) => files.digest))]).toStrictEqual([
    expect.stringMatching(/^sha256:/u),
  ]);
});

test('it proves legacy native artifacts by their disk without rewriting the stored wire digest', async () => {
  const zfs = buildStubZfsStorage('tank/review');

  const ctx = await setupTest({
    env: { IMP_STORAGE_BACKEND: 'zfs', IMP_ZFS_ROOT: 'tank/review' },
    createStorage: zfs.createStorage,
  });

  const id = toTagged<FilesID>('md-legacy-wire');
  const streams = ctx.impd.storage.streams;

  const wire = new Blob([
    buildMockSendBegin(),
    '{"guid":"legacy","baseGuid":null,"files":{"rootfs.ext4":"ZGlzaw=="}}',
  ]);

  const bytes = await wire.bytes();

  const sha256 = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');

  const legacyDigest = buildArtifactManifest({
    kind: 'move-disk',
    parentDigest: null,
    meta: null,
    parts: [{ part: 'zfs-stream', sha256, sizeBytes: wire.size }],
  }).digest;

  invariant(streams);

  await streams.receive(
    { stageKey: 'legacy-stream-stage', artifactId: id, quotaBytes: 4096, diskBytes: 4 },
    wire.stream(),
  );

  await streams.commit('legacy-stream-stage', id);

  await seedLegacyNativeArtifact(ctx.db, id, legacyDigest);

  const owner = ctx.impd.openHolds('review-files');
  const hold = { holder: owner.buildHolder('legacy-stream') };

  await ctx.impd.tableCore.transact((trx) => ctx.impd.files.holdFiles(trx, id, hold));

  const [listed] = await ctx.impd.files.listFiles({ id });
  const [sealed] = await ctx.impd.files.sealFiles([id], new AbortController().signal);

  invariant(sealed?.digest !== null && sealed?.digest !== undefined);

  const fetched = await ctx.impd.files.createFiles(
    { kind: 'move-disk', hold, digest: sealed.digest, roomBytes: 4096 },
    (paths) => writeFile(paths.disk, 'disk'),
  );

  const stored = await ctx.db
    .selectFrom('artifacts')
    .select('digest')
    .where('id', '=', id)
    .executeTakeFirstOrThrow();

  expect({ listed: listed?.digest, fetched, stored }).toMatchObject({
    listed: null,
    fetched: { diskBytes: 4, digest: sealed.digest },
    stored: { digest: legacyDigest },
  });
});

test('it closes the other views and drops their holds after one unmount fails', async () => {
  let fails = true;
  const unmounted: string[] = [];

  const ctx = await setupTest({}, (argv) => {
    if (argv[0] === 'umount' && argv[1] !== undefined) {
      if (fails) {
        fails = false;
        throw new Error('view busy');
      }

      unmounted.push(argv[1]);
    }

    return Promise.resolve();
  });

  const first = toTagged<FilesID>('f-first-view');
  const second = toTagged<FilesID>('f-second-view');
  const hold = { holder: ctx.impd.openHolds('review-files').buildHolder('views') };

  await ctx.impd.files.createFiles({ id: first, kind: 'image', hold, roomBytes: 4096 }, (paths) =>
    writeFile(paths.disk, 'first'),
  );

  await ctx.impd.files.createFiles({ id: second, kind: 'image', hold, roomBytes: 4096 }, (paths) =>
    writeFile(paths.disk, 'second'),
  );

  const opened = await ctx.impd.files.openFiles([first, second]);

  ctx.stack.defer(opened.close);

  await ctx.impd.tableCore.transact((trx) => ctx.impd.files.dropFiles(trx, hold));

  await expect(opened.close()).rejects.toThrow('view busy');

  const swept = await ctx.impd.files.sweep({ isDryRun: false, removesUnknown: false });

  const secondPath = opened.paths.get(second);

  invariant(secondPath !== undefined);

  expect({ swept, unmounted }).toStrictEqual({
    swept: { removed: [second], kept: [] },
    unmounted: [secondPath.disk],
  });
});

test('it credits allocated bytes when a file writer grows its reservation', async () => {
  let usedBytes = 0;

  const ctx = await setupTest({
    env: { IMP_DISK_RESERVE_GIB: '1' },
    boundaries: {
      readDiskSpace: () =>
        Promise.resolve({ usedBytes, availableBytes: 1024 ** 3 + 8192 - usedBytes }),
    },
  });

  const id = toTagged<FilesID>('f-grown-reserve');
  const hold = { holder: ctx.impd.openHolds('review-files').buildHolder('growing') };

  const saved = await ctx.impd.files.createFiles(
    { id, kind: 'image', hold, roomBytes: 4096 },
    async (paths, grow) => {
      await writeFile(paths.disk, Buffer.alloc(4096, 1));

      const info = await lstat(paths.disk);

      usedBytes = info.blocks * 512;

      await grow(8192);
    },
  );

  expect(saved).toMatchObject({ id, diskBytes: 4096 });
});

test.each(['ENOSPC', 'EDQUOT'])(
  'it returns DISK_FULL and cleans its stage when writing reports %s',
  async (code) => {
    const ctx = await setupTest();

    const id = toTagged<FilesID>('f-disk-full-review');
    const hold = { holder: ctx.impd.openHolds('review-files').buildHolder('disk-full') };

    const result = await ctx.impd.files.createFiles(
      { id, kind: 'image', hold, roomBytes: 4096 },
      async (paths) => {
        await writeFile(paths.disk, 'disk');

        throw Object.assign(new Error('stage write failed'), { code });
      },
    );

    expect({ result, stages: await ctx.impd.storage.readArtifactKeys('new-') }).toStrictEqual({
      result: buildRefused('DISK_FULL', 'Not enough disk room to save f-disk-full-review.'),
      stages: [],
    });
  },
);

test.each([
  { root: 'tank/review', diagnostic: 'Disk quota exceeded', isFull: true },
  {
    root: 'tank/review',
    diagnostic: 'cannot receive new filesystem stream: destination DATASET space quota exceeded.',
    isFull: true,
  },
  {
    root: 'tank/imp data',
    diagnostic: 'cannot receive new filesystem stream: destination DATASET space quota exceeded.',
    isFull: true,
  },
  {
    root: 'tank/imp data',
    diagnostic: 'cannot receive new filesystem stream: destination DATASET already exists',
    isFull: false,
  },
  {
    root: 'tank/review',
    diagnostic:
      'cannot receive new filesystem stream: invalid property value "space quota exceeded"',
    isFull: false,
  },
])('it cleans up a failed ZFS receive on "$root" reporting "$diagnostic"', async (row) => {
  let receive: { target: string; error: Error } | undefined;

  const ctx = await setupTest({
    env: { IMP_STORAGE_BACKEND: 'zfs', IMP_ZFS_ROOT: row.root },
    createStorage: (dataDir) => {
      const root = row.root;
      const zfs = buildStubZfs({ root, rootDir: dataDir });

      return createZfsBackend({
        dataDir,
        root,
        run: zfs.run,
        readMounts: zfs.readMounts,
        readModuleVersion: () => '2.4.4',
        streams: {
          ...zfs.streams,
          writeTo: (argv) => {
            const target = argv.at(-1);

            invariant(target !== undefined && target.endsWith('@base'));

            const stderr = row.diagnostic.replace('DATASET', target.slice(0, -'@base'.length));
            const error = buildExitError(argv, { exitCode: 1, stderr });

            receive = { target, error };

            return Promise.reject(error);
          },
        },
      });
    },
  });

  const id = toTagged<FilesID>('f-recv-quota');
  const hold = { holder: ctx.impd.openHolds('review-files').buildHolder('quota') };

  const stream = new Blob([buildMockSendBegin()]).stream();

  const before = await readLiveStorage(ctx.db);

  const outcome = await toSettledResult(
    ctx.impd.files.createFiles({ id, kind: 'image', hold, roomBytes: 0 }, async (paths) => {
      invariant(paths.receive);

      await paths.receive({ output: stream, close: () => {} }, { maxBytes: 4096, diskBytes: 4 });
    }),
  );

  invariant(receive);

  const after = await readLiveStorage(ctx.db);

  expect({
    outcome,
    configuredRoot: ctx.config.zfsRoot,
    usesConfiguredRoot: receive.target.startsWith(`${row.root}/artifacts/`),
    stages: await ctx.impd.storage.readArtifactKeys('new-'),
    artifactKeys: after.artifactKeys,
    published: await ctx.impd.files.listFiles({ id }),
    locked: stream.locked,
  }).toStrictEqual({
    outcome: row.isFull
      ? {
          status: 'fulfilled',
          value: buildRefused('DISK_FULL', 'Not enough disk room to save f-recv-quota.'),
        }
      : { status: 'rejected', reason: receive.error },
    configuredRoot: row.root,
    usesConfiguredRoot: true,
    stages: [],
    artifactKeys: before.artifactKeys,
    published: [],
    locked: false,
  });
});

test('it credits private XFS extents when a clone overwrite keeps the same block count', async () => {
  let usedBytes = 0;

  const ctx = await setupTest({
    env: { IMP_DISK_RESERVE_GIB: '1' },
    boundaries: {
      readDiskSpace: () =>
        Promise.resolve({ usedBytes, availableBytes: 1024 ** 3 + 8192 - usedBytes }),
    },
    createStorage: (dataDir) =>
      createXfsBackend({
        dataDir,
        run: runCommand,
        now: () => 0,
        cloneFile: (from, to) => cp(from, to),
        readFileExtents: () =>
          Promise.resolve({
            isComplete: true,
            extents: [
              {
                logical: 0,
                physical: 4096 + usedBytes,
                length: 4096,
                flags: usedBytes === 0 ? EXTENT_FLAGS.shared : 0,
              },
            ],
          }),
      }),
  });

  const hold = { holder: ctx.impd.openHolds('review-files').buildHolder('clone-space') };
  const base = toTagged<FilesID>('f-clone-space-base');
  const id = toTagged<FilesID>('f-clone-space-child');

  await ctx.impd.files.createFiles({ id: base, kind: 'image', hold, roomBytes: 4096 }, (paths) =>
    writeFile(paths.disk, Buffer.alloc(4096, 1)),
  );

  const saved = await ctx.impd.files.createFiles(
    { id, base, kind: 'image', hold, roomBytes: 4096 },
    async (paths, grow) => {
      await writeFile(paths.disk, Buffer.alloc(4096, 2), { flag: 'r+' });

      usedBytes = 4096;

      await grow(8192);
    },
  );

  expect(saved).toMatchObject({ id, diskBytes: 4096 });
});

test.each([
  {
    timing: 'before sampling',
    roomBytes: 4096,
    initialUsedBytes: 4096,
    usedByRead: [],
    otherBytes: 0,
    cancels: false,
    saved: true,
    checks: 1,
  },
  {
    timing: 'between samples',
    roomBytes: 4096,
    initialUsedBytes: 0,
    usedByRead: [4096],
    otherBytes: 0,
    cancels: false,
    saved: true,
    checks: 2,
  },
  {
    timing: 'across two transaction groups',
    roomBytes: 8192,
    initialUsedBytes: 0,
    usedByRead: [4096, 8192],
    otherBytes: 0,
    cancels: false,
    saved: true,
    checks: 3,
  },
  {
    timing: 'between samples with less space on retry',
    roomBytes: 4096,
    initialUsedBytes: 0,
    usedByRead: [4096],
    otherBytes: 4096,
    cancels: false,
    saved: false,
    checks: 2,
  },
  {
    timing: 'once before the measured credit stops below the reservation',
    roomBytes: 8192,
    initialUsedBytes: 0,
    usedByRead: [4096],
    otherBytes: 4096,
    cancels: false,
    saved: false,
    checks: 2,
  },
  {
    timing: 'past the reservation without any usable credit increase',
    roomBytes: 4096,
    initialUsedBytes: 8192,
    usedByRead: [12_288],
    otherBytes: 0,
    cancels: false,
    saved: false,
    checks: 1,
  },
  {
    timing: 'between samples when the writer cancels',
    roomBytes: 4096,
    initialUsedBytes: 0,
    usedByRead: [4096],
    otherBytes: 0,
    cancels: true,
    saved: false,
    checks: 1,
  },
])('it checks current ZFS clone headroom when its overwrite commits $timing', async (row) => {
  let usedBytes = 0;
  let isOverwritten = false;
  let poolReads = 0;

  const controller = new AbortController();

  const freeBeforeWriteBytes = row.roomBytes + 4096;

  const ctx = await setupTest({
    env: { IMP_DISK_RESERVE_GIB: '1', IMP_STORAGE_BACKEND: 'zfs', IMP_ZFS_ROOT: 'tank/review' },
    boundaries: {
      readDiskSpace: () => {
        if (isOverwritten) {
          usedBytes = row.usedByRead[poolReads] ?? usedBytes;
          poolReads += 1;

          if (row.cancels) {
            controller.abort(new Error('writer canceled growth'));
          }
        }

        const used = usedBytes + (poolReads > 1 ? row.otherBytes : 0);

        return Promise.resolve({
          usedBytes: used,
          availableBytes: 1024 ** 3 + freeBeforeWriteBytes - used,
        });
      },
    },
    createStorage: (dataDir) => {
      const root = 'tank/review';
      const zfs = buildStubZfs({ root, rootDir: dataDir });

      return createZfsBackend({
        dataDir,
        root,
        streams: zfs.streams,
        readMounts: zfs.readMounts,
        readModuleVersion: () => '2.4.4',
        run: (argv, options) =>
          argv.includes('used,available') && argv.at(-1)?.includes('/artifacts/new-') === true
            ? Promise.resolve({ exitCode: 0, stdout: `${String(usedBytes)}\t8192\n`, stderr: '' })
            : zfs.run(argv, options),
      });
    },
  });

  const hold = { holder: ctx.impd.openHolds('review-files').buildHolder('clone-space') };
  const base = toTagged<FilesID>('f-zfs-clone-space-base');
  const id = toTagged<FilesID>('f-zfs-clone-space-child');

  await ctx.impd.files.createFiles({ id: base, kind: 'image', hold, roomBytes: 0 }, (paths) =>
    writeFile(paths.disk, Buffer.alloc(row.roomBytes, 1)),
  );

  const result = await toSettledResult(
    ctx.impd.files.createFiles(
      { id, base, kind: 'image', hold, roomBytes: row.roomBytes },
      async (paths, grow) => {
        await writeFile(paths.disk, Buffer.alloc(row.roomBytes, 2), { flag: 'r+' });

        isOverwritten = true;
        usedBytes = row.initialUsedBytes;

        await grow(freeBeforeWriteBytes, controller.signal);
      },
    ),
  );

  const expected = row.cancels
    ? { status: 'rejected', reason: { message: 'writer canceled growth' } }
    : {
        status: 'fulfilled',
        value: row.saved
          ? { id, diskBytes: row.roomBytes }
          : buildRefused('DISK_FULL', `Not enough disk room to save ${id}.`),
      };

  expect({
    result,
    poolReads,
    stageKeys: await ctx.impd.storage.readArtifactKeys('new-'),
  }).toMatchObject({ result: expected, poolReads: row.checks, stageKeys: [] });
});

test('it protects an unheld existing file while waiting for its digest', async () => {
  const hashing = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();

  const ctx = await setupTest({}, async (argv) => {
    if (argv[0] === 'ionice') {
      hashing.resolve();

      await finish.promise;
    }
  });

  const first = { holder: ctx.impd.openHolds('review-files').buildHolder('first') };
  const second = { holder: ctx.impd.openHolds('review-reuse').buildHolder('second') };
  const id = toTagged<FilesID>('f-reuse-protected');

  const sha256 = new Bun.CryptoHasher('sha256').update('disk').digest('hex');

  const digest = buildArtifactManifest({
    kind: 'image',
    parts: [{ part: 'disk', sizeBytes: 4, sha256 }],
    parentDigest: null,
    meta: null,
  }).digest;

  await ctx.impd.files.createFiles({ id, kind: 'image', hold: first, roomBytes: 4096 }, (paths) =>
    writeFile(paths.disk, 'disk'),
  );

  await ctx.impd.tableCore.transact((trx) => ctx.impd.files.dropFiles(trx, first));

  const waiting = toSettledResult(
    ctx.impd.files.createFiles({ id, digest, kind: 'image', hold: second, roomBytes: 0 }, () => {
      throw new Error('the existing file must not be written');
    }),
  );

  ctx.stack.defer(async () => {
    finish.resolve();

    await waiting;
  });

  await hashing.promise;

  await ctx.impd.readRetention()();

  const kept = await ctx.impd.files.listFiles({ id });

  finish.resolve();

  const result = await waiting;

  expect({ kept: kept.map((files) => files.id), result }).toStrictEqual({
    kept: [id],
    result: { status: 'fulfilled', value: expect.objectContaining({ id, digest }) },
  });
});

test('it previews and removes an unheld child and its newly unheld base in one sweep', async () => {
  const ctx = await setupTest();

  const base = toTagged<FilesID>('f-sweep-ancestor');
  const child = toTagged<FilesID>('f-sweep-descendant');
  const hold = { holder: ctx.impd.openHolds('review-files').buildHolder('sweep') };

  await ctx.impd.files.createFiles({ id: base, kind: 'image', hold, roomBytes: 4096 }, (paths) =>
    writeFile(paths.disk, 'base'),
  );

  await ctx.impd.files.createFiles(
    { id: child, base, kind: 'image', hold, roomBytes: 4096 },
    (paths) => writeFile(paths.disk, 'child'),
  );

  await ctx.impd.tableCore.transact((trx) => ctx.impd.files.dropFiles(trx, hold));

  const dry = await ctx.impd.files.sweep({ isDryRun: true, removesUnknown: false });
  const swept = await ctx.impd.files.sweep({ isDryRun: false, removesUnknown: false });

  expect({ dry, swept, remaining: await ctx.impd.files.listFiles({ id: base }) }).toStrictEqual({
    dry: { removed: [child, base], kept: [] },
    swept: { removed: [child, base], kept: [] },
    remaining: [],
  });
});

test('it saves without using the legacy whole-tree byte counter', async () => {
  const ctx = await setupTest({
    createStorage: (dataDir) => {
      const backend = createXfsBackend({ dataDir, run: runCommand, now: () => 0 });

      return {
        ...backend,
        writeArtifactTree: () => Promise.reject(new Error('legacy byte-counting path')),
      };
    },
  });

  const id = toTagged<FilesID>('f-no-walk');
  const hold = { holder: ctx.impd.openHolds('review-files').buildHolder('no-walk') };

  const saved = await ctx.impd.files.createFiles(
    { id, kind: 'image', hold, roomBytes: 4096 },
    (paths) => writeFile(paths.disk, 'disk'),
  );

  expect(saved).toMatchObject({ id, diskBytes: 4 });
});

test('it reads the same checkpoint through Files and the old artifact store', async () => {
  const ctx = await setupTest();

  await ctx.impd.storage.createImpDisk('disk-owner', { kind: 'empty' });

  await writeFile(ctx.impd.storage.resolveImpPaths('disk-owner').disk, 'checkpoint disk');

  const old = await ctx.impd.governed.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: 'disk-owner' },
    source: { kind: 'imp-disk', impId: 'disk-owner' },
    holder: 'pin:checkpoint',
  });

  invariant(old.kind === 'created');

  const id = toTagged<FilesID>(old.artifact.id);

  const [saved] = await ctx.impd.files.listFiles({ id });
  const opened = await ctx.impd.files.openFiles([id]);

  ctx.stack.defer(opened.close);

  const path = opened.paths.get(id);

  invariant(path !== undefined);

  expect({ saved, disk: await readFile(path.disk, 'utf8') }).toStrictEqual({
    saved: {
      id,
      kind: 'checkpoint',
      origin: null,
      wasPending: false,
      diskBytes: 15,
      memory: null,
      createdAtMs: old.artifact.createdAt.getTime(),
      digest: old.artifact.digest,
      isMissing: false,
      holds: [{ feature: 'pin', key: 'checkpoint' }],
    },
    disk: 'checkpoint disk',
  });
});

test('it keeps open files across a sweep after the last feature hold is dropped', async () => {
  const ctx = await setupTest();

  const scope = ctx.impd.openHolds('test-files');
  const hold = { holder: scope.buildHolder('test'), label: 'base' };
  const id = toTagged<FilesID>('f-borrowed');

  await ctx.impd.files.createFiles({ id, kind: 'image', hold, roomBytes: 4096 }, (paths) =>
    writeFile(paths.disk, 'disk'),
  );

  const opened = await ctx.impd.files.openFiles([id]);

  ctx.stack.defer(opened.close);

  await ctx.impd.tableCore.transact((trx) => ctx.impd.files.dropFiles(trx, hold));

  const request = { isDryRun: false, removesUnknown: false };

  const whileOpen = await ctx.impd.files.sweep(request);

  const path = opened.paths.get(id);

  invariant(path !== undefined);

  const disk = await readFile(path.disk, 'utf8');

  await opened.close();

  const dryRun = await ctx.impd.files.sweep({ isDryRun: true, removesUnknown: false });
  const retained = await ctx.impd.files.listFiles({ id });
  const afterClose = await ctx.impd.files.sweep(request);

  expect({ whileOpen, dryRun, retained, afterClose, disk }).toStrictEqual({
    whileOpen: { removed: [], kept: [] },
    dryRun: { removed: [id], kept: [] },
    retained: [expect.objectContaining({ id, isMissing: false })],
    afterClose: { removed: [id], kept: [] },
    disk: 'disk',
  });
});

test('it proves the same disk digest as background sealing and refuses other bytes', async () => {
  const ctx = await setupTest();

  const scope = ctx.impd.openHolds('test-files');
  const hold = { holder: scope.buildHolder('test') };
  const id = toTagged<FilesID>('f-background');

  await ctx.impd.files.createFiles({ id, kind: 'image', hold, roomBytes: 4096 }, (paths) =>
    writeFile(paths.disk, 'disk'),
  );

  const [sealed] = await ctx.impd.files.sealFiles([id], new AbortController().signal);

  invariant(sealed?.digest !== undefined && sealed.digest !== null);

  const fetched = await ctx.impd.files.createFiles(
    {
      kind: 'image',
      digest: sealed.digest,
      hold,
      roomBytes: 4096,
    },
    (paths) => writeFile(paths.disk, 'disk'),
  );

  const wrong = await ctx.impd.files.createFiles(
    {
      id: toTagged<FilesID>('f-wrong'),
      kind: 'image',
      digest: sealed.digest,
      hold,
      roomBytes: 4096,
    },
    (paths) => writeFile(paths.disk, 'other bytes'),
  );

  expect({ fetched, wrong, stages: await ctx.impd.storage.readArtifactKeys('new-') }).toStrictEqual(
    {
      fetched: { ...sealed, id: expect.any(String), createdAtMs: expect.any(Number) },
      wrong: buildRefused('FILES_DIFFER', 'File f-wrong has a different digest.'),
      stages: [],
    },
  );
});

test('it sends and receives the same bytes through Files on ZFS', async () => {
  const zfs = buildStubZfsStorage('tank/imp');

  const ctx = await setupTest({
    env: { IMP_STORAGE_BACKEND: 'zfs', IMP_ZFS_ROOT: 'tank/imp' },
    createStorage: zfs.createStorage,
  });

  const scope = ctx.impd.openHolds('test-files');
  const hold = { holder: scope.buildHolder('native') };
  const source = toTagged<FilesID>('f-native-source');
  const target = toTagged<FilesID>('f-native-target');
  const streams = ctx.impd.files.streams;

  invariant(streams !== null);

  await ctx.impd.files.createFiles(
    { id: source, kind: 'move-disk', hold, roomBytes: 4096 },
    (paths) => writeFile(paths.disk, 'saved disk'),
  );

  const stream = await streams.open(source);

  onTestFinished(stream.body.close);

  const saved = await ctx.impd.files.createFiles(
    { id: target, kind: 'move-disk', hold, roomBytes: 0 },
    async (paths) => {
      invariant(paths.receive !== null);

      await paths.receive(stream.body, { maxBytes: stream.maxBytes, diskBytes: 10 });
    },
  );

  const sourcePath = await ctx.readDiskPath(source);
  const targetPath = await ctx.readDiskPath(target);

  expect({
    saved,
    source: await readFile(sourcePath, 'utf8'),
    target: await readFile(targetPath, 'utf8'),
    stages: await ctx.impd.storage.readArtifactKeys('new-'),
  }).toStrictEqual({
    saved: {
      id: target,
      kind: 'move-disk',
      origin: null,
      wasPending: false,
      diskBytes: 10,
      memory: null,
      createdAtMs: expect.any(Number),
      digest: null,
      isMissing: false,
      holds: [{ feature: 'test-files', key: 'native' }],
    },
    source: 'saved disk',
    target: 'saved disk',
    stages: [],
  });
});

test.each([
  { maxBytes: 312, diskBytes: 4, error: 'over the 312-byte limit' },
  { maxBytes: 4096, diskBytes: 3, error: 'rootfs.ext4 is 4 bytes long' },
])('it leaves no files or row when a native arrival refuses $error', async (row) => {
  const zfs = buildStubZfsStorage('tank/imp');

  const ctx = await setupTest({
    env: { IMP_STORAGE_BACKEND: 'zfs', IMP_ZFS_ROOT: 'tank/imp' },
    createStorage: zfs.createStorage,
  });

  const id = toTagged<FilesID>('f-refused-stream');
  const owner = ctx.impd.openHolds('test-files');
  const holds = { holder: owner.buildHolder('refused-stream') };

  const datasets = zfs
    .readPool()
    .listDatasets()
    .filter((name) => name.includes('/artifacts/'));

  const source = new Blob([
    buildMockSendBegin(),
    '{"guid":"one","baseGuid":null,"files":{"rootfs.ext4":"ZGlzaw=="}}',
  ]).stream();

  let closes = 0;

  await expect(
    ctx.impd.files.createFiles(
      { id, kind: 'move-disk', hold: holds, roomBytes: 0 },
      async (paths) => {
        invariant(paths.receive !== null);

        await paths.receive(
          {
            output: source,
            close: () => {
              closes += 1;
            },
          },
          row,
        );
      },
    ),
  ).rejects.toThrow(row.error);

  expect({
    closes,
    datasets: zfs
      .readPool()
      .listDatasets()
      .filter((name) => name.includes('/artifacts/')),
    files: await ctx.impd.files.listFiles({ id }),
    arrivals: await ctx.impd.db.selectFrom('artifact_arrivals').select('id').execute(),
  }).toStrictEqual({ closes: 1, datasets, files: [], arrivals: [] });
});

test('it refuses to stream memory parts as a native disk', async () => {
  const zfs = buildStubZfsStorage('tank/imp');

  const ctx = await setupTest({
    env: { IMP_STORAGE_BACKEND: 'zfs', IMP_ZFS_ROOT: 'tank/imp' },
    createStorage: zfs.createStorage,
  });

  const id = toTagged<FilesID>('f-disk-and-memory');
  const owner = ctx.impd.openHolds('test-files');

  const systemDrive = new Bun.CryptoHasher('sha256').update('drive').digest('hex');

  await ctx.impd.files.createFiles(
    {
      id,
      kind: 'checkpoint',
      hold: { holder: owner.buildHolder('warm') },
      roomBytes: 4096,
      memory: {
        version: 1,
        host: {},
        guestLink: null,
        systemDrive,
        diskPath: '/rootfs.ext4',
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

  const streams = ctx.impd.files.streams;

  invariant(streams !== null);

  await expect(streams.open(id)).rejects.toThrow('do not have a native disk-only stream');
});

test('it starts with a block clone of the base and leaves the base bytes alone', async () => {
  const ctx = await setupTest();

  const scope = ctx.impd.openHolds('test-files');
  const hold = { holder: scope.buildHolder('clone') };
  const base = toTagged<FilesID>('f-base');
  const child = toTagged<FilesID>('f-child');

  await ctx.impd.files.createFiles({ id: base, kind: 'image', hold, roomBytes: 4096 }, (paths) =>
    writeFile(paths.disk, 'base-tail'),
  );

  await ctx.impd.files.createFiles(
    { id: child, base, kind: 'image', hold, roomBytes: 4096 },
    (paths) => writeFile(paths.disk, 'fork', { flag: 'r+' }),
  );

  const basePath = await ctx.readDiskPath(base);
  const childPath = await ctx.readDiskPath(child);

  expect({
    base: await readFile(basePath, 'utf8'),
    child: await readFile(childPath, 'utf8'),
  }).toStrictEqual({
    base: 'base-tail',
    child: 'fork-tail',
  });
});

test('it gives files with a base the digest of the same files without one', async () => {
  const ctx = await setupTest();

  const holder = ctx.impd.openHolds('test-files').buildHolder('digest');
  const base = toTagged<FilesID>('f-base');
  const child = toTagged<FilesID>('f-child');
  const plain = toTagged<FilesID>('f-plain');
  const request = { kind: 'image', hold: { holder }, roomBytes: 4096 } as const;

  await ctx.impd.files.createFiles({ ...request, id: base }, (paths) =>
    writeFile(paths.disk, 'base-tail'),
  );

  await ctx.impd.files.createFiles({ ...request, id: child, base }, (paths) =>
    writeFile(paths.disk, 'fork', { flag: 'r+' }),
  );

  await ctx.impd.files.createFiles({ ...request, id: plain }, (paths) =>
    writeFile(paths.disk, 'fork-tail'),
  );

  const sealed = await ctx.impd.files.sealFiles([child, plain], new AbortController().signal);

  expect([...new Set(sealed.map((files) => files.digest))]).toStrictEqual([
    expect.stringMatching(/^sha256:/u),
  ]);
});

test('it serializes two arrivals of the same ID and only writes the first disk', async () => {
  const ctx = await setupTest();

  const scope = ctx.impd.openHolds('test-files');
  const id = toTagged<FilesID>('f-once');
  const staged = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const first = ctx.impd.files.createFiles(
    { id, kind: 'image', hold: { holder: scope.buildHolder('first') }, roomBytes: 4096 },
    async (paths) => {
      await writeFile(paths.disk, 'first');

      staged.resolve();

      await release.promise;
    },
  );

  ctx.stack.defer(() => {
    release.resolve();
  });

  await staged.promise;

  const second = ctx.impd.files.createFiles(
    { id, kind: 'image', hold: { holder: scope.buildHolder('second') }, roomBytes: 4096 },
    () => {
      throw new Error('A duplicate arrival must not call the writer.');
    },
  );

  release.resolve();

  await Promise.all([first, second]);

  const [saved] = await ctx.impd.files.listFiles({ id });

  expect(saved?.holds).toStrictEqual([
    { feature: 'test-files', key: 'first' },
    { feature: 'test-files', key: 'second' },
  ]);
});

test('it hides arrivals until commit and removes the stage when the caller refuses publication', async () => {
  const ctx = await setupTest();

  const scope = ctx.impd.openHolds('test-files');
  const refusal = buildRefused('TEST_REFUSED', 'Publication refused.');
  const id = toTagged<FilesID>('f-cut');
  const before = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const creating = ctx.impd.files.createFiles(
    {
      id,
      kind: 'image',
      hold: { holder: scope.buildHolder('test') },
      roomBytes: 4096,
    },
    async (paths) => {
      await writeFile(paths.disk, 'disk');

      before.resolve();

      await release.promise;
    },
    () => Promise.resolve(refusal),
  );

  onTestFinished(() => {
    release.resolve();
  });

  await before.promise;

  const pending = await ctx.impd.files.listFiles({ id });

  release.resolve();

  const result = await creating;

  expect({
    pending,
    result,
    keys: await ctx.impd.storage.readArtifactKeys('new-'),
    saved: await ctx.impd.files.listFiles({ id }),
  }).toStrictEqual({
    pending: [],
    result: refusal,
    keys: [],
    saved: [],
  });
});

test('it sweeps an ended arrival when its first cleanup failed', async () => {
  let failed = false;

  const ctx = await setupTest({
    createStorage: (dataDir) => {
      const backend = createXfsBackend({ dataDir, run: runCommand, now: () => 0 });

      return {
        ...backend,
        removeArtifact: async (key) => {
          if (key.startsWith('new-') && !failed) {
            failed = true;
            throw new Error('stage removal failed');
          }

          await backend.removeArtifact(key);
        },
      };
    },
  });

  const id = toTagged<FilesID>('f-ended');
  const holds = ctx.impd.openHolds('test-files');

  await expect(
    ctx.impd.files.createFiles(
      {
        id,
        kind: 'image',
        roomBytes: 4096,
        hold: { holder: holds.buildHolder('ended') },
      },
      (paths) => writeFile(paths.disk, 'disk'),
      () => Promise.resolve(buildRefused('TEST_REFUSED', 'Refused.')),
    ),
  ).rejects.toThrow('stage removal failed');

  const dry = await ctx.impd.files.sweep({ isDryRun: true, removesUnknown: false });
  const staged = await ctx.impd.storage.readArtifactKeys('new-');
  const swept = await ctx.impd.files.sweep({ isDryRun: false, removesUnknown: false });

  expect({
    dry,
    staged,
    swept,
    after: await ctx.impd.storage.readArtifactKeys('new-'),
  }).toStrictEqual({
    dry: { removed: [id], kept: [] },
    staged: [expect.any(String)],
    swept: { removed: [id], kept: [] },
    after: [],
  });
});

test('it refuses memory notes of an unreadable version before calling the writer', async () => {
  const ctx = await setupTest();

  const scope = ctx.impd.openHolds('test-files');
  const id = toTagged<FilesID>('f-notes');

  const result = await ctx.impd.files.createFiles(
    {
      id,
      kind: 'checkpoint',
      hold: { holder: scope.buildHolder('notes') },
      roomBytes: 0,
      memory: { version: 2 },
    },
    () => {
      throw new Error('The writer must not run.');
    },
  );

  expect({ result, keys: await ctx.impd.storage.readArtifactKeys('new-') }).toStrictEqual({
    result: buildRefused('NOTES_UNREADABLE', 'The memory notes of f-notes are unreadable.'),
    keys: [],
  });
});

test('it checks the disk reserve even for a zero-byte arrival', async () => {
  const ctx = await setupTest({
    boundaries: {
      readDiskSpace: () => Promise.resolve({ usedBytes: 1024, availableBytes: 0 }),
    },
  });

  const scope = ctx.impd.openHolds('test-files');
  const id = toTagged<FilesID>('f-no-room');

  const result = await ctx.impd.files.createFiles(
    {
      id,
      kind: 'image',
      hold: { holder: scope.buildHolder('reserve') },
      roomBytes: 0,
    },
    () => {
      throw new Error('The writer must not run.');
    },
  );

  expect({ result, keys: await ctx.impd.storage.readArtifactKeys('new-') }).toStrictEqual({
    result: buildRefused('DISK_FULL', 'Not enough disk room to save f-no-room.'),
    keys: [],
  });
});

test.each([
  { cut: 'staged', keys: [], holds: [] },
  { cut: 'before-rename', keys: [], holds: [] },
  { cut: 'after-rename', keys: [], holds: [] },
  { cut: 'published', keys: ['f-cut'], holds: [{ feature: 'test-files', key: 'cut' }] },
  { cut: 'reuse-sealing', keys: ['f-cut'], holds: [] },
])('it recovers a saved-file writer killed at $cut when impd starts', async (row) => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const dataDir = await mkdtemp(join(tmpdir(), 'impd-files-cut-'));

  stack.defer(() => rm(dataDir, { recursive: true, force: true }));

  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, '../test-utils/vm/run-saved-file-arrival-cut.ts'),
      dataDir,
      row.cut,
    ],
    { stdout: 'ignore', stderr: 'pipe' },
  );

  stack.defer(() => {
    child.kill();
  });

  const stderr = await new Response(child.stderr).text();

  await child.exited;

  invariant(child.signalCode === 'SIGKILL', stderr);

  const ctx = await startTestImpd(stack, {
    dataDir,
    openDatabase: (now) => openHostDatabase(new Database(join(dataDir, 'arrival.sqlite')), now),
  });

  const saved = await ctx.impd.files.listFiles({ id: toTagged<FilesID>('f-cut') });
  const keys = await ctx.impd.storage.readArtifactKeys('saved-');

  expect({
    fileCount: keys.length,
    stages: await ctx.impd.storage.readArtifactKeys('new-'),
    saved: saved.map((file) => String(file.id)),
    holds: saved.flatMap((file) => file.holds),
    temporaryHolds: await ctx.impd.db
      .selectFrom('file_holds')
      .select('holder')
      .where('holder', 'like', 'files-arrival:%')
      .execute(),
    arrivals: await ctx.impd.db.selectFrom('artifact_arrivals').select('id').execute(),
  }).toStrictEqual({
    fileCount: row.keys.length,
    stages: [],
    saved: [...row.keys],
    holds: [...row.holds],
    temporaryHolds: [],
    arrivals: [],
  });
});
