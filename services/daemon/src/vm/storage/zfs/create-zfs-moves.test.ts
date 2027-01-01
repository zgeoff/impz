import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStreamRunner, runCommand } from '@impz/process-bun';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import invariant from 'tiny-invariant';
import { runChecked } from '../../../platform/process/run-checked';
import {
  createMoveHosts,
  createZfsUbuntuImage,
} from '../../../test-utils/imp-ops/create-move-hosts';
import { writeSyncedFile } from '../../../test-utils/platform/write-synced-file';
import { writeSyncedHead } from '../../../test-utils/platform/write-synced-head';
import { createZfsTestDataset } from '../../../test-utils/vm/create-zfs-test-dataset';
import { readZfsTestPool } from '../../../test-utils/vm/read-zfs-test-pool';
import { seedLegacyZfsCheckpoint } from '../../../test-utils/vm/seed-legacy-zfs-checkpoint';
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

  const buildOptions = (set: Readonly<{ dataDir: string; root: string }>) => ({
    dataDir: set.dataDir,
    createStorage: (directory: string) => {
      const backend = createZfsBackend({
        dataDir: directory,
        root: set.root,
        isUiomoveBugAllowed: true,
        run: runCommand,
        streams: createStreamRunner(),
      });

      backends.push(backend);

      return backend;
    },
  });

  const hosts = await createMoveHosts(stack, {
    isShared: options.isShared === true,
    source: buildOptions(sourceSet),
    target: buildOptions(targetSet),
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
    targetHost: { run: runCommand, dataDir: targetSet.dataDir, root: targetSet.root },
    listSourceSets: () =>
      runChecked(
        ['zfs', 'list', '-H', '-o', 'name', '-t', 'all', '-r', sourceSet.root],
        {},
        runCommand,
      ),
  };
}

test.skipIf(readZfsTestPool() === null)(
  'it moves a stopped imp between two ZFS impds with its checkpoint and its disk',
  async () => {
    const ctx = await setupTest();

    await createZfsUbuntuImage(ctx.source);

    const created = await createReadyImp(ctx.source.client, { name: 'dev', image: 'ubuntu' });

    await ctx.source.client.imps.stop({ name: 'dev' });

    writeSyncedHead(ctx.source.storage.resolveImpPaths(created.id).disk, 'hello');

    await ctx.source.client.checkpoints.create({ name: 'dev', label: 'one' });

    writeSyncedHead(ctx.source.storage.resolveImpPaths(created.id).disk, 'world');

    await ctx.runMove('dev');

    const disk = ctx.target.storage.resolveImpPaths(created.id).disk;

    const moved = await ctx.target.client.imps.get({ name: 'dev' });
    const checkpoints = await ctx.target.client.checkpoints.list({ name: 'dev' });
    const left = await ctx.source.client.imps.list();
    const sourceSets = await ctx.listSourceSets();

    const movedHead = readFileSync(disk, 'utf8').slice(0, 5);

    const started = await ctx.target.client.imps.start({ name: 'dev' });

    await ctx.target.client.imps.stop({ name: 'dev', force: true });
    await ctx.target.client.checkpoints.restore({ name: 'dev', checkpoint: 'one' });

    expect({
      id: moved.id,
      state: moved.state,
      labels: checkpoints.map((checkpoint) => checkpoint.label),
      head: movedHead,
      started: started.state,
      restored: readFileSync(disk, 'utf8').slice(0, 5),
      left,
    }).toStrictEqual({
      id: created.id,
      state: 'stopped',
      labels: ['one'],
      head: 'world',
      started: 'running',
      restored: 'hello',
      left: [],
    });

    expect(sourceSets).not.toInclude(created.id);
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it wakes an imp that moved asleep between two ZFS impds from its memory',
  async () => {
    const ctx = await setupTest({ isShared: true });

    await createZfsUbuntuImage(ctx.source);

    const created = await createReadyImp(ctx.source.client, { name: 'dev', image: 'ubuntu' });

    writeSyncedHead(ctx.source.storage.resolveImpPaths(created.id).disk, 'awake');

    await ctx.source.client.imps.sleep({ name: 'dev' });
    await ctx.runMove('dev');

    const moved = await ctx.target.client.imps.get({ name: 'dev' });
    const left = await ctx.source.client.imps.list();
    const sourceSets = await ctx.listSourceSets();

    const disk = readFileSync(ctx.target.storage.resolveImpPaths(created.id).disk, 'utf8');

    const woken = await ctx.target.client.imps.wake({ name: 'dev' });

    expect({
      id: moved.id,
      state: moved.state,
      head: disk.slice(0, 5),
      woken: woken.state,
      loads: ctx.target.fake.loads.length,
      left,
    }).toStrictEqual({
      id: created.id,
      state: 'sleeping',
      head: 'awake',
      woken: 'running',
      loads: 1,
      left: [],
    });

    expect(sourceSets).not.toInclude(created.id);
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it reads the checkpoints of a disk written block by block from their snapshots',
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
