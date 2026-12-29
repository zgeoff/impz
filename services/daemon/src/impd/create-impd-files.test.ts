import { Database } from 'bun:sqlite';
import { expect, onTestFinished, test } from 'bun:test';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { buildRefused } from '../core/tables/refused';
import type { FilesID } from '../core/tables/types';
import { openDatabase } from '../platform/db/open-database';
import { buildMockSendBegin } from '../test-utils/vm/build-mock-send-begin';
import { buildStubZfsStorage } from '../test-utils/vm/build-stub-zfs-storage';
import { createXfsBackend } from '../vm/storage/create-xfs-backend';

async function setupTest(options: TestImpdOptions = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const host = await startTestImpd(stack, {
    ...options,
    boundaries: {
      ...options.boundaries,
      runCommand: async (argv, settings) => {
        const [command, action, source, target] = argv;

        if (command === 'mount' && action === '--bind') {
          invariant(source !== undefined && target !== undefined);

          await copyFile(source, target);

          return { exitCode: 0, stdout: '', stderr: '' };
        }

        if (command === 'mount' || command === 'umount') {
          return { exitCode: 0, stdout: '', stderr: '' };
        }

        return runCommand(argv, settings);
      },
    },
  });

  return { ...host, stack };
}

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
  const retained = await ctx.impd.storage.readArtifactKeys(id);
  const afterClose = await ctx.impd.files.sweep(request);

  expect({ whileOpen, dryRun, retained, afterClose, disk }).toStrictEqual({
    whileOpen: { removed: [], kept: [] },
    dryRun: { removed: [id], kept: [] },
    retained: [id],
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

  const sourcePath = await ctx.impd.storage.openPart(source, 'disk');
  const targetPath = await ctx.impd.storage.openPart(target, 'disk');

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

  const basePath = await ctx.impd.storage.openPart(base, 'disk');
  const childPath = await ctx.impd.storage.openPart(child, 'disk');

  expect({
    base: await readFile(basePath, 'utf8'),
    child: await readFile(childPath, 'utf8'),
  }).toStrictEqual({
    base: 'base-tail',
    child: 'fork-tail',
  });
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
    openDatabase: (now) => openDatabase(new Database(join(dataDir, 'arrival.sqlite')), now),
  });

  const saved = await ctx.impd.files.listFiles({ id: toTagged<FilesID>('f-cut') });

  expect({
    files: await ctx.impd.storage.readArtifactKeys('f-cut'),
    stages: await ctx.impd.storage.readArtifactKeys('new-'),
    saved: saved.map((file) => String(file.id)),
    holds: saved.flatMap((file) => file.holds),
    arrivals: await ctx.impd.db.selectFrom('artifact_arrivals').select('id').execute(),
  }).toStrictEqual({
    files: [...row.keys],
    stages: [],
    saved: [...row.keys],
    holds: [...row.holds],
    arrivals: [],
  });
});
