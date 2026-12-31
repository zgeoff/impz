import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStreamRunner, runCommand } from '@impz/process-bun';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { listCheckpoints } from '../../../features/checkpoints/checkpoint-record';
import { readImpByName } from '../../../platform/db/list-imps';
import { runChecked } from '../../../platform/process/run-checked';
import { createImage } from '../../../services/images/storage/create-image';
import { createMoveHosts } from '../../../test-utils/imp-ops/create-move-hosts';
import { buildMockNewImage } from '../../../test-utils/imps/build-mock-new-image';
import { writeSyncedFile } from '../../../test-utils/platform/write-synced-file';
import { writeSyncedHead } from '../../../test-utils/platform/write-synced-head';
import { buildStubCpuCgroups } from '../../../test-utils/vm/build-stub-cpu-cgroups';
import { createZfsTestDataset } from '../../../test-utils/vm/create-zfs-test-dataset';
import { readSleepFiles } from '../../../test-utils/vm/read-sleep-files';
import { readSleepMeta } from '../../../test-utils/vm/read-sleep-meta';
import { readZfsTestPool } from '../../../test-utils/vm/read-zfs-test-pool';
import { seedLegacyZfsCheckpoint } from '../../../test-utils/vm/seed-legacy-zfs-checkpoint';
import { seedLegacyZfsImage } from '../../../test-utils/vm/seed-legacy-zfs-image';
import { writeChangedBlocks } from '../write-changed-blocks';
import { createZfsBackend } from './zfs-backend';
import type { ZfsBackend } from './zfs-backend';

async function setupTest(
  options: Readonly<{
    isShared?: boolean;
    target?: Pick<TestImpdOptions, 'env' | 'cgroups'>;
  }> = {},
) {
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
          run: runCommand,
          streams: createStreamRunner(),
        });

        backends.push(backend);

        return backend;
      },
    },
    target: {
      ...options.target,
      dataDir: targetSet.dataDir,
      createStorage: (directory) => {
        const backend = createZfsBackend({
          dataDir: directory,
          root: targetSet.root,
          isUiomoveBugAllowed: true,
          run: runCommand,
          streams: createStreamRunner(),
        });

        backends.push(backend);

        return backend;
      },
    },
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

    const created = await ctx.source.imps.createImp({
      name: 'dev',
      image: await ctx.source.images.resolveImage('ubuntu'),
      diskMib: 1,
    });

    await ctx.sourceApp.client.imps.stop({ name: 'dev' });

    writeSyncedHead(ctx.source.storage.resolveImpPaths(created.id).disk, 'hello');

    await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

    writeSyncedHead(ctx.source.storage.resolveImpPaths(created.id).disk, 'world');

    const status = await ctx.runMove('dev');
    const moved = await ctx.targetApp.client.imps.get({ name: 'dev' });
    const checkpoints = await ctx.targetApp.client.checkpoints.list({ name: 'dev' });
    const left = await readImpByName(ctx.source.db, 'dev');

    const movedDisk = readFileSync(ctx.target.storage.resolveImpPaths(created.id).disk, 'utf8');

    const [landed] = await listCheckpoints(ctx.target.db, created.id);

    invariant(landed);

    const landedPath = await ctx.target.storage.openPart(landed.storageKey, 'disk');

    const checkpointDisk = readFileSync(landedPath, 'utf8');

    const sourceSets = await runChecked(
      ['zfs', 'list', '-H', '-o', 'name', '-t', 'all', '-r', ctx.sourceRoot],
      {},
      runCommand,
    );

    expect(status).toStrictEqual({ ticketId: expect.any(String), phase: 'committed' });
    expect(moved).toMatchObject({ id: created.id, state: 'stopped' });
    expect(moved.move).toBeUndefined();
    expect(checkpoints.map((checkpoint) => checkpoint.label)).toStrictEqual(['one']);
    expect(movedDisk).toStartWith('world');
    expect(checkpointDisk).toStartWith('hello');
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

    const created = await ctx.source.imps.createImp({
      name: 'dev',
      image: await ctx.source.images.resolveImage('ubuntu'),
      diskMib: 1,
    });

    await ctx.sourceApp.client.imps.stop({ name: 'dev' });

    writeSyncedHead(ctx.source.storage.resolveImpPaths(created.id).disk, 'hello');

    await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });
    await ctx.runMove('dev');

    const started = await ctx.targetApp.client.imps.start({ name: 'dev' });

    expect(started.state).toBe('running');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it moves a sleeping imp warm between two ZFS impds into its slot with its memory',
  async () => {
    const ctx = await setupTest({
      isShared: true,
      target: { env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' } },
    });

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

    await createReadyImp(ctx.sourceApp.client, { name: 'first', image: 'ubuntu' });

    const created = await ctx.source.imps.createImp({
      name: 'dev',
      image: await ctx.source.images.resolveImage('ubuntu'),
      diskMib: 1,
    });

    writeSyncedHead(ctx.source.storage.resolveImpPaths(created.id).disk, 'warm');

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

    const sourceSets = await runChecked(
      ['zfs', 'list', '-H', '-o', 'name', '-t', 'all', '-r', ctx.sourceRoot],
      {},
      runCommand,
    );

    expect(status).toStrictEqual({ ticketId: expect.any(String), phase: 'committed' });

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
    const ctx = await setupTest({
      isShared: true,
      target: {
        env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' },
        cgroups: buildStubCpuCgroups().cgroups,
      },
    });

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

    const created = await ctx.source.imps.createImp({
      name: 'dev',
      image: await ctx.source.images.resolveImage('ubuntu'),
      diskMib: 1,
    });

    writeSyncedHead(ctx.source.storage.resolveImpPaths(created.id).disk, 'warm');

    await ctx.sourceApp.client.imps.sleep({ name: 'dev' });
    await ctx.runMove('dev');

    const woken = await ctx.targetApp.client.imps.wake({ name: 'dev' });

    expect(woken.state).toBe('running');
    expect(ctx.target.fake.wakes).toHaveLength(1);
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

    const landed = await ctx.target.storage.openMoveSource([
      { id: 'cp-x0', key: 'a/cp-x0' },
      { id: 'cp-x1', key: 'a/cp-x1' },
    ]);

    ctx.stack.defer(() => landed.close());

    expect(
      [...landed.checkpointPaths, ctx.target.storage.resolveImpPaths('a').disk].map((path) =>
        readFileSync(path, 'utf8'),
      ),
    ).toStrictEqual(['one', 'two', 'three']);
  },
);
