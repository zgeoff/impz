import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import invariant from 'tiny-invariant';
import { createImage } from '../../../platform/db/create-image';
import { readImpByName } from '../../../platform/db/list-imps';
import { runChecked, runCommand } from '../../../platform/process/run-command';
import { createMoveHosts } from '../../../test-utils/imp-ops/create-move-hosts';
import { buildMockNewImage } from '../../../test-utils/imps/build-mock-new-image';
import { writeSyncedFile } from '../../../test-utils/platform/write-synced-file';
import { createZfsTestDataset } from '../../../test-utils/vm/create-zfs-test-dataset';
import { readSleepFiles } from '../../../test-utils/vm/read-sleep-files';
import { readSleepMeta } from '../../../test-utils/vm/read-sleep-meta';
import { readZfsTestPool } from '../../../test-utils/vm/read-zfs-test-pool';
import { seedLegacyZfsCheckpoint } from '../../../test-utils/vm/seed-legacy-zfs-checkpoint';
import { seedLegacyZfsImage } from '../../../test-utils/vm/seed-legacy-zfs-image';
import { writeChangedBlocks } from '../write-changed-blocks';
import { createZfsBackend } from './zfs-backend';
import type { ZfsBackend } from './zfs-backend';

async function setupTest(options: Readonly<{ isShared?: boolean }> = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const pool = readZfsTestPool();

  invariant(pool);

  const sourceSet = await createZfsTestDataset(stack, pool);
  const targetSet = await createZfsTestDataset(stack, pool);

  const backends: ZfsBackend[] = [];

  stack.defer(async () => {
    await Promise.all(backends.map((backend) => backend.waitForReclaim()));
  });

  const hosts = await createMoveHosts(stack, {
    isShared: options.isShared === true,
    source: {
      dataDir: sourceSet.dataDir,
      createStorage: (directory) => {
        const backend = createZfsBackend({
          dataDir: directory,
          root: sourceSet.root,
          isUiomoveBugAllowed: true,
        });

        backends.push(backend);

        return backend;
      },
    },
    target: {
      dataDir: targetSet.dataDir,
      createStorage: (directory) => {
        const backend = createZfsBackend({
          dataDir: directory,
          root: targetSet.root,
          isUiomoveBugAllowed: true,
        });

        backends.push(backend);

        return backend;
      },
    },
    moveTimeoutMs: 120_000,
  });

  await hosts.source.storage.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await hosts.target.storage.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  return {
    ...hosts,
    stack,
    sourceRoot: sourceSet.root,
    targetRoot: targetSet.root,
    sourceHost: { run: runCommand, dataDir: sourceSet.dataDir, root: sourceSet.root },
    targetHost: { run: runCommand, dataDir: targetSet.dataDir, root: targetSet.root },
  };
}

test.skipIf(readZfsTestPool() === null)(
  'it moves a stopped imp cold between two ZFS impds with its checkpoint and its disk',
  async () => {
    const ctx = await setupTest();

    await seedLegacyZfsImage(ctx.sourceHost, 'sha256:ubuntu', (directory) => {
      writeSyncedFile(join(directory, 'rootfs.ext4'), 'rootfs');
      writeSyncedFile(join(directory, 'config.json'), '{}');

      return Promise.resolve();
    });

    await createImage(
      ctx.source.db,
      buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
    );

    await seedLegacyZfsImage(ctx.targetHost, 'sha256:ubuntu', (directory) => {
      writeSyncedFile(join(directory, 'rootfs.ext4'), 'rootfs');
      writeSyncedFile(join(directory, 'config.json'), '{}');

      return Promise.resolve();
    });

    await createImage(
      ctx.target.db,
      buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
    );

    const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

    await ctx.sourceApp.client.imps.stop({ name: 'dev' });

    writeSyncedFile(ctx.source.storage.resolveImpPaths(created.id).disk, 'hello');

    await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

    writeSyncedFile(ctx.source.storage.resolveImpPaths(created.id).disk, 'world');

    const status = await ctx.runMove('dev');
    const moved = await ctx.targetApp.client.imps.get({ name: 'dev' });
    const checkpoints = await ctx.targetApp.client.checkpoints.list({ name: 'dev' });
    const left = await readImpByName(ctx.source.db, 'dev');

    const movedDisk = readFileSync(ctx.target.storage.resolveImpPaths(created.id).disk, 'utf8');

    const targetSets = await runChecked([
      'zfs',
      'list',
      '-H',
      '-o',
      'name',
      '-t',
      'all',
      '-r',
      ctx.targetRoot,
    ]);

    const sourceSets = await runChecked([
      'zfs',
      'list',
      '-H',
      '-o',
      'name',
      '-t',
      'all',
      '-r',
      ctx.sourceRoot,
    ]);

    expect(status).toMatchObject({ isDone: true, error: null });
    expect(moved).toMatchObject({ id: created.id, state: 'stopped' });
    expect(moved.move).toBeUndefined();
    expect(checkpoints.map((checkpoint) => checkpoint.label)).toStrictEqual(['one']);
    expect(movedDisk).toStartWith('world');

    expect(targetSets.split('\n')).toSatisfyAny((name: string) =>
      name.endsWith(`@${checkpoints[0]?.id ?? 'none'}`),
    );

    expect(sourceSets).not.toInclude(created.id);
    expect(left).toBeUndefined();
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it starts an imp that moved cold between two ZFS impds',
  async () => {
    const ctx = await setupTest();

    await seedLegacyZfsImage(ctx.sourceHost, 'sha256:ubuntu', (directory) => {
      writeSyncedFile(join(directory, 'rootfs.ext4'), 'rootfs');
      writeSyncedFile(join(directory, 'config.json'), '{}');

      return Promise.resolve();
    });

    await createImage(
      ctx.source.db,
      buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
    );

    await seedLegacyZfsImage(ctx.targetHost, 'sha256:ubuntu', (directory) => {
      writeSyncedFile(join(directory, 'rootfs.ext4'), 'rootfs');
      writeSyncedFile(join(directory, 'config.json'), '{}');

      return Promise.resolve();
    });

    await createImage(
      ctx.target.db,
      buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
    );

    const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

    await ctx.sourceApp.client.imps.stop({ name: 'dev' });

    writeSyncedFile(ctx.source.storage.resolveImpPaths(created.id).disk, 'hello');

    await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });
    await ctx.runMove('dev');

    const started = await ctx.targetApp.client.imps.start({ name: 'dev' });

    expect(started.state).toBe('running');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it moves a sleeping imp warm between two ZFS impds into its slot with its memory',
  async () => {
    const ctx = await setupTest({ isShared: true });

    await seedLegacyZfsImage(ctx.sourceHost, 'sha256:ubuntu', (directory) => {
      writeSyncedFile(join(directory, 'rootfs.ext4'), 'rootfs');
      writeSyncedFile(join(directory, 'config.json'), '{}');

      return Promise.resolve();
    });

    await createImage(
      ctx.source.db,
      buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
    );

    await seedLegacyZfsImage(ctx.targetHost, 'sha256:ubuntu', (directory) => {
      writeSyncedFile(join(directory, 'rootfs.ext4'), 'rootfs');
      writeSyncedFile(join(directory, 'config.json'), '{}');

      return Promise.resolve();
    });

    await createImage(
      ctx.target.db,
      buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
    );

    await ctx.sourceApp.client.imps.create({ name: 'first', image: 'ubuntu' });

    const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

    writeSyncedFile(ctx.source.storage.resolveImpPaths(created.id).disk, 'warm');

    await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

    const status = await ctx.runMove('dev');
    const moved = await readImpByName(ctx.target.db, 'dev');

    const paths = ctx.target.storage.resolveImpPaths(created.id);

    const meta = await readSleepMeta(ctx.target.db, paths.impId);
    const files = await readSleepFiles(ctx.target, created.id);

    invariant(files);

    const mem = readFileSync(files.memFile, 'utf8');
    const movedDisk = readFileSync(paths.disk, 'utf8');

    const left = await readImpByName(ctx.source.db, 'dev');

    const sourceSets = await runChecked([
      'zfs',
      'list',
      '-H',
      '-o',
      'name',
      '-t',
      'all',
      '-r',
      ctx.sourceRoot,
    ]);

    expect(status).toMatchObject({ isDone: true, error: null });

    expect(moved).toMatchObject({
      id: created.id,
      slot: created.slot,
      state: 'sleeping',
      moveState: null,
    });

    expect(created.slot).toBe(1);
    expect(meta).not.toBeNull();
    expect(mem).toBe('mem');
    expect(movedDisk).toStartWith('warm');
    expect(sourceSets).not.toInclude(created.id);
    expect(left).toBeUndefined();
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it wakes an imp that moved warm between two ZFS impds from its memory',
  async () => {
    const ctx = await setupTest({ isShared: true });

    await seedLegacyZfsImage(ctx.sourceHost, 'sha256:ubuntu', (directory) => {
      writeSyncedFile(join(directory, 'rootfs.ext4'), 'rootfs');
      writeSyncedFile(join(directory, 'config.json'), '{}');

      return Promise.resolve();
    });

    await createImage(
      ctx.source.db,
      buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
    );

    await seedLegacyZfsImage(ctx.targetHost, 'sha256:ubuntu', (directory) => {
      writeSyncedFile(join(directory, 'rootfs.ext4'), 'rootfs');
      writeSyncedFile(join(directory, 'config.json'), '{}');

      return Promise.resolve();
    });

    await createImage(
      ctx.target.db,
      buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
    );

    const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

    writeSyncedFile(ctx.source.storage.resolveImpPaths(created.id).disk, 'warm');

    await ctx.sourceApp.client.imps.sleep({ name: 'dev' });
    await ctx.runMove('dev');

    const woken = await ctx.targetApp.client.imps.wake({ name: 'dev' });

    expect(woken.state).toBe('running');
    expect(ctx.target.fake.wakes).toHaveLength(1);
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it moves a restored imp to another ZFS host with every checkpoint and its disk',
  async () => {
    const ctx = await setupTest();

    await seedLegacyZfsImage(ctx.sourceHost, 'sha256:real', (directory) => {
      writeSyncedFile(join(directory, 'rootfs.ext4'), 'image');

      return Promise.resolve();
    });

    await seedLegacyZfsImage(ctx.targetHost, 'sha256:real', (directory) => {
      writeSyncedFile(join(directory, 'rootfs.ext4'), 'image');

      return Promise.resolve();
    });

    await ctx.source.storage.createImpDisk('a', { kind: 'artifact', key: 'sha256:real' });

    writeSyncedFile(ctx.source.storage.resolveImpPaths('a').disk, 'one');

    await seedLegacyZfsCheckpoint(ctx.sourceHost, 'a', 'cp-one');

    writeSyncedFile(ctx.source.storage.resolveImpPaths('a').disk, 'two');

    await seedLegacyZfsCheckpoint(ctx.sourceHost, 'a', 'cp-two');

    await ctx.source.storage.restoreImpDisk('a', 'a/cp-one', () => Promise.resolve());

    writeSyncedFile(ctx.source.storage.resolveImpPaths('a').disk, 'three');

    await seedLegacyZfsCheckpoint(ctx.sourceHost, 'a', 'cp-three');

    writeSyncedFile(ctx.source.storage.resolveImpPaths('a').disk, 'four');

    const moving = await ctx.source.storage.openMoveSource(
      'a',
      [
        { id: 'cp-one', key: 'a/cp-one' },
        { id: 'cp-two', key: 'a/cp-two' },
        { id: 'cp-three', key: 'a/cp-three' },
      ],
      'zfs',
    );

    ctx.stack.defer(() => moving.close());

    if (moving.kind !== 'zfs') {
      throw new Error('expected a ZFS move source');
    }

    const ids = ['cp-new1', 'cp-new2', 'cp-new3'];

    const received = await ctx.target.storage.receiveMoveSnapshots(
      'a',
      moving.steps.map((step) => ({
        isCheckpoint: step.checkpointId !== null,
        dataset: step.dataset,
        base: step.base,
      })),
      (index) => moving.steps[index]?.open().stdout ?? new ReadableStream(),
      () => ids.shift() ?? 'cp-none',
    );

    const landed = await ctx.target.storage.openMoveSource(
      'a',
      received.map((checkpoint) => ({ id: checkpoint.id, key: `a/${checkpoint.id}` })),
      'files',
    );

    ctx.stack.defer(() => landed.close());

    if (landed.kind !== 'files') {
      throw new Error('expected a files move source');
    }

    expect(moving.steps.map((step) => step.base)).toStrictEqual([null, 0, 0, 2]);

    expect(
      [...landed.checkpointPaths, landed.diskPath].map((path) => readFileSync(path, 'utf8')),
    ).toStrictEqual(['one', 'two', 'three', 'four']);
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it lands a move from XFS on ZFS as a disk written block by block, checkpoints as snapshots',
  async () => {
    const ctx = await setupTest();

    const incomingDir = mkdtempSync(join(tmpdir(), 'zfs-move-incoming-'));

    onTestFinished(() => {
      rmSync(incomingDir, { recursive: true, force: true });
    });

    await ctx.target.storage.createImpDisk('a', { kind: 'empty' });

    for (const [index, text] of ['one', 'two'].entries()) {
      writeSyncedFile(join(incomingDir, 'incoming'), text);

      await writeChangedBlocks(
        join(incomingDir, 'incoming'),
        ctx.target.storage.resolveImpPaths('a').disk,
      );

      await seedLegacyZfsCheckpoint(ctx.targetHost, 'a', `cp-x${String(index)}`);
    }

    writeSyncedFile(join(incomingDir, 'incoming'), 'three');

    await writeChangedBlocks(
      join(incomingDir, 'incoming'),
      ctx.target.storage.resolveImpPaths('a').disk,
    );

    const landed = await ctx.target.storage.openMoveSource(
      'a',
      [
        { id: 'cp-x0', key: 'a/cp-x0' },
        { id: 'cp-x1', key: 'a/cp-x1' },
      ],
      'files',
    );

    ctx.stack.defer(() => landed.close());

    if (landed.kind !== 'files') {
      throw new Error('expected a files move source');
    }

    expect(
      [...landed.checkpointPaths, landed.diskPath].map((path) => readFileSync(path, 'utf8')),
    ).toStrictEqual(['one', 'two', 'three']);
  },
);
