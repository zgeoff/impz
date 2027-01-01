import { expect } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { StageMark, WorkID } from '../../core/drivers/disk/types';
import type { FilesID } from '../../core/tables/types';
import { buildStagedArtifactId } from '../../vm/storage/build-staged-artifact-id';
import type { LiveStorage, StorageBackend } from '../../vm/storage/storage-backend';
import { toStageKey } from '../../vm/storage/to-stage-key';
import { createZfsCommands } from '../../vm/storage/zfs/zfs-commands';
import { withNamedImp } from '../core/with-named-imp';
import { seedLegacyZfsCheckpoint } from '../vm/seed-legacy-zfs-checkpoint';
import { CAPTURE_ID, CHECKPOINT_ID, DISK_ID, FILES_ID, LIVE, WORK_ID } from './constants';
import { createDiskFixture } from './create-disk-fixture';
import { createFixtureStorage } from './create-fixture-storage';
import { DISK_CALLS } from './disk-calls';
import { runDiskReplay } from './run-disk-replay';
import { seedDiskRetention } from './seed-disk-retention';
import type { DiskFixture } from './types';

export const diskContract = {
  async checkStage(kind: DiskFixture) {
    const ctx = await createDiskFixture(kind);

    const name = ctx.resource.root === null ? 'rootfs.ext4' : 'disk.ext4';

    await seedFiles(ctx.driver.storage, name);
    await seedDisk(ctx.driver.storage);

    const driver = await runDiskReplay(ctx, 'stageDisk');
    const mark = await DISK_CALLS.stageDisk(driver);
    const swapped = await DISK_CALLS.swapDisk(driver, mark);

    expect(swapped).toStrictEqual({
      kind: 'swapped',
      diskBytes: 6,
      needsFiles: ctx.resource.root !== null,
    });

    expect(readFileSync(driver.resolveDisk(DISK_ID), 'utf8')).toBe('source');
  },
  async checkSwap(kind: DiskFixture) {
    const ctx = await createDiskFixture(kind);

    await seedDisk(ctx.driver.storage);
    await seedFiles(ctx.driver.storage);

    const mark = await DISK_CALLS.stageDisk(ctx.driver);
    const driver = await runDiskReplay(ctx, 'swapDisk', undefined, mark);
    const result = await DISK_CALLS.swapDisk(driver, mark);

    const file = ctx.resource.root === null ? 'disk.ext4' : 'rootfs.ext4';
    const old = join(ctx.resource.dataDir, 'staging', `old-${WORK_ID}`, file);

    expect(result).toStrictEqual({
      kind: 'swapped',
      diskBytes: 6,
      needsFiles: ctx.resource.root !== null,
    });

    expect(readFileSync(driver.resolveDisk(DISK_ID), 'utf8')).toBe('source');
    expect(readFileSync(old, 'utf8')).toBe('before');
  },
  async checkDrop(kind: DiskFixture) {
    const ctx = await createDiskFixture(kind);

    await seedDisk(ctx.driver.storage);
    await seedFiles(ctx.driver.storage);

    const mark = await DISK_CALLS.stageDisk(ctx.driver);

    await DISK_CALLS.swapDisk(ctx.driver, mark);

    const driver = await runDiskReplay(ctx, 'dropStage');

    await DISK_CALLS.dropStage(driver);

    expect(existsSync(join(ctx.resource.dataDir, 'staging', `old-${WORK_ID}`))).toBeFalse();
    expect(existsSync(join(ctx.resource.dataDir, 'staging', `op-${WORK_ID}`))).toBeFalse();
    expect(readFileSync(driver.resolveDisk(DISK_ID), 'utf8')).toBe('source');
  },
  async checkLostStage(kind: DiskFixture) {
    const ctx = await createDiskFixture(kind);

    await seedDisk(ctx.driver.storage);
    await seedFiles(ctx.driver.storage);

    const mark = await DISK_CALLS.stageDisk(ctx.driver);

    await DISK_CALLS.dropStage(ctx.driver);

    const result = await DISK_CALLS.swapDisk(ctx.driver, mark);

    expect(result.kind).toBe('unchanged');
    expect(readFileSync(ctx.driver.resolveDisk(DISK_ID), 'utf8')).toBe('before');
  },
  async checkMissingDisks(kind: DiskFixture) {
    const ctx = await createDiskFixture(kind);

    await seedFiles(ctx.driver.storage);

    const mark = await DISK_CALLS.stageDisk(ctx.driver);

    await DISK_CALLS.dropStage(ctx.driver);

    const result = await DISK_CALLS.swapDisk(ctx.driver, mark);

    expect(result.kind).toBe('unsettled');
  },
  async checkMigratedDisk(kind: DiskFixture) {
    const ctx = await createDiskFixture(kind);

    const storage = ctx.driver.storage;
    const disk = storage.resolveImpPaths(DISK_ID);
    const root = ctx.resource.root;
    const key = toTagged<FilesID>(`${DISK_ID}/${CHECKPOINT_ID}`);

    await seedDisk(storage);

    const checkpoint =
      root === null
        ? Bun.write(join(disk.checkpointsDir, CHECKPOINT_ID, 'disk.ext4'), 'before')
        : seedLegacyZfsCheckpoint({ root, run: ctx.command }, DISK_ID, CHECKPOINT_ID);

    await checkpoint;

    writeFileSync(disk.disk, 'after');

    const mark = await ctx.driver.stageDisk(WORK_ID, key);
    const result = await DISK_CALLS.swapDisk(ctx.driver, mark);

    await DISK_CALLS.dropStage(ctx.driver);
    await storage.stop();

    expect(result).toStrictEqual({ kind: 'swapped', diskBytes: 6, needsFiles: root !== null });
    expect(readFileSync(disk.disk, 'utf8')).toBe('before');

    await expect(storage.readPartState(key, 'disk')).resolves.toBe('present');
  },
  async checkRename(kind: 'zfs' | 'stub-zfs', failure: 'first' | 'second' | 'both' | 'reply') {
    const ctx = await createDiskFixture(kind);

    await seedFiles(ctx.driver.storage);
    await seedDisk(ctx.driver.storage);

    const mark = await DISK_CALLS.stageDisk(ctx.driver);

    const root = ctx.resource.root;
    const disk = `${root}/disks/${DISK_ID}`;
    const stage = `${root}/staging/op-${WORK_ID}`;
    const old = `${root}/staging/old-${WORK_ID}`;

    ctx.setCommand(async (args, options) => {
      const [, verb, source] = args;

      const fails =
        (failure === 'first' && source === disk) ||
        (failure !== 'first' && source === stage) ||
        (failure === 'both' && source === old);

      if (verb === 'rename' && fails) {
        if (failure === 'reply') {
          await ctx.command(args, options);
        }

        return { exitCode: 1, stdout: '', stderr: 'rename interrupted' };
      }

      return ctx.command(args, options);
    });

    const result = await DISK_CALLS.swapDisk(ctx.driver, mark);

    const expected = {
      first: 'unchanged',
      second: 'unchanged',
      both: 'unsettled',
      reply: 'swapped',
    } as const;

    const contents = { first: 'before', second: 'before', both: null, reply: 'source' };
    const path = ctx.driver.resolveDisk(DISK_ID);
    const actual = existsSync(path) ? readFileSync(path, 'utf8') : null;

    expect(result.kind).toBe(expected[failure]);
    expect(actual).toBe(contents[failure]);
  },
  async checkConflict(kind: DiskFixture) {
    const ctx = await createDiskFixture(kind);

    const driver = ctx.driver;

    await seedDisk(driver.storage);
    await seedFiles(driver.storage);

    const mark = await DISK_CALLS.stageDisk(driver);

    await DISK_CALLS.swapDisk(driver, mark);
    await driver.storage.removeImpDisk(DISK_ID, []);
    await driver.storage.createImpDisk(DISK_ID, { kind: 'empty' });

    writeFileSync(driver.resolveDisk(DISK_ID), 'other');

    await driver.storage.start(LIVE);

    const result = await DISK_CALLS.swapDisk(driver, mark);

    const file = ctx.resource.root === null ? 'disk.ext4' : 'rootfs.ext4';

    expect(result.kind).toBe('unsettled');

    expect(
      readFileSync(join(ctx.resource.dataDir, 'staging', `old-${WORK_ID}`, file), 'utf8'),
    ).toBe('before');

    expect(readFileSync(driver.resolveDisk(DISK_ID), 'utf8')).toBe('other');
  },
  async checkFailedStage(kind: DiskFixture) {
    const ctx = await createDiskFixture(kind);

    await seedFiles(ctx.driver.storage);
    await seedDisk(ctx.driver.storage);

    const storage = createFixtureStorage(ctx.resource, ctx.command, undefined, () => {
      throw new Error('stage flush failed');
    });

    ctx.stack.defer(storage.stop);

    await expect(storage.stageDisk(WORK_ID, FILES_ID)).rejects.toThrow('stage flush failed');

    const name = `op-${WORK_ID}`;

    expect(existsSync(join(ctx.resource.dataDir, 'staging', name))).toBeFalse();
    expect(readFileSync(ctx.driver.resolveDisk(DISK_ID), 'utf8')).toBe('before');

    if (ctx.resource.root !== null) {
      const zfs = createZfsCommands(ctx.command);

      await expect(
        zfs.listIfPresent(`${ctx.resource.root}/staging/${name}`),
      ).resolves.toStrictEqual([]);
    }
  },
  async checkInstall(kind: DiskFixture) {
    const ctx = await createDiskFixture(kind);

    await seedFiles(ctx.driver.storage);

    const mark = await DISK_CALLS.stageDisk(ctx.driver);
    const installed = await DISK_CALLS.swapDisk(ctx.driver, mark);
    const replay = await DISK_CALLS.swapDisk(ctx.driver, mark);

    expect(installed).toStrictEqual({
      kind: 'swapped',
      diskBytes: 6,
      needsFiles: ctx.resource.root !== null,
    });

    expect(replay).toStrictEqual(installed);
    expect(readFileSync(ctx.driver.resolveDisk(DISK_ID), 'utf8')).toBe('source');
  },
  async checkWrongMark(kind: DiskFixture) {
    const ctx = await createDiskFixture(kind);

    await seedDisk(ctx.driver.storage);
    await seedFiles(ctx.driver.storage);

    await DISK_CALLS.stageDisk(ctx.driver);

    const result = await DISK_CALLS.swapDisk(ctx.driver, toTagged<StageMark>('123'));

    expect(result.kind).toBe('unchanged');
    expect(readFileSync(ctx.driver.resolveDisk(DISK_ID), 'utf8')).toBe('before');
  },
  async checkLink(kind: DiskFixture) {
    const ctx = await createDiskFixture(kind);

    await seedDisk(ctx.driver.storage);
    await seedFiles(ctx.driver.storage);

    const mark = await DISK_CALLS.stageDisk(ctx.driver);

    const name = ctx.resource.root === null ? 'disk.ext4' : 'rootfs.ext4';
    const path = join(ctx.resource.dataDir, 'staging', `op-${WORK_ID}`, name);

    unlinkSync(path);
    symlinkSync(ctx.driver.resolveDisk(DISK_ID), path);

    await expect(DISK_CALLS.swapDisk(ctx.driver, mark)).rejects.toThrow(/invalid disk/u);

    expect(readFileSync(ctx.driver.resolveDisk(DISK_ID), 'utf8')).toBe('before');
  },
  async checkSavedLink(kind: 'xfs' | 'stand-in') {
    const ctx = await createDiskFixture(kind);

    await seedDisk(ctx.driver.storage);
    await seedFiles(ctx.driver.storage);

    const mark = await DISK_CALLS.stageDisk(ctx.driver);

    const path = join(ctx.resource.dataDir, 'staging', `old-${WORK_ID}`);

    mkdirSync(path);
    writeFileSync(join(path, 'disk.ext4'), 'other');

    const result = await DISK_CALLS.swapDisk(ctx.driver, mark);

    expect(result.kind).toBe('unsettled');
    expect(readFileSync(ctx.driver.resolveDisk(DISK_ID), 'utf8')).toBe('before');
    expect(readFileSync(join(path, 'disk.ext4'), 'utf8')).toBe('other');
  },
  async checkInode(kind: 'xfs' | 'stand-in') {
    const ctx = await createDiskFixture(kind);

    await seedDisk(ctx.driver.storage);
    await seedFiles(ctx.driver.storage);

    const mark = await DISK_CALLS.stageDisk(ctx.driver);

    const path = join(ctx.resource.dataDir, 'staging', `op-${WORK_ID}`, 'disk.ext4');
    const links = statSync(path).nlink;

    unlinkSync(path);
    writeFileSync(path, 'other');

    const result = await DISK_CALLS.swapDisk(ctx.driver, mark);

    expect(links).toBe(2);
    expect(result.kind).toBe('unchanged');
    expect(readFileSync(ctx.driver.resolveDisk(DISK_ID), 'utf8')).toBe('before');
  },
  async checkFilename(kind: 'zfs' | 'stub-zfs') {
    const ctx = await createDiskFixture(kind);

    await seedFiles(ctx.driver.storage);
    await seedDisk(ctx.driver.storage);

    const mark = await DISK_CALLS.stageDisk(ctx.driver);

    const stage = join(ctx.resource.dataDir, 'staging', `op-${WORK_ID}`);

    renameSync(join(stage, 'rootfs.ext4'), join(stage, 'disk.ext4'));

    const result = await DISK_CALLS.swapDisk(ctx.driver, mark);

    expect(result).toStrictEqual({ kind: 'swapped', diskBytes: 6, needsFiles: true });
    expect(readFileSync(ctx.driver.resolveDisk(DISK_ID), 'utf8')).toBe('source');
  },
  async checkClone(kind: DiskFixture) {
    const ctx = await createDiskFixture(kind);

    await seedFiles(ctx.driver.storage);

    const path = ctx.driver.resolveDisk(DISK_ID);

    const driver = await runDiskReplay(ctx, 'createDisk', () => {
      expect(readFileSync(path, 'utf8')).toBe('source');

      writeFileSync(path, 'edited');
    });

    await driver.storage.createImpDisk(DISK_ID, { kind: 'artifact', key: FILES_ID });

    const result = await DISK_CALLS.createDisk(driver);
    const source = await driver.storage.openPart(FILES_ID, 'disk');

    expect(result).toStrictEqual({ diskBytes: 6, needsFiles: ctx.resource.root !== null });
    expect(readFileSync(path, 'utf8')).toBe('edited');
    expect(readFileSync(source, 'utf8')).toBe('source');
  },
  async checkGrowth(kind: DiskFixture) {
    const ctx = await createDiskFixture(kind);

    await seedDisk(ctx.driver.storage);

    const driver = await runDiskReplay(ctx, 'growDisk');

    await DISK_CALLS.growDisk(driver);
    await driver.growDisk(DISK_ID, 2);

    expect(statSync(driver.resolveDisk(DISK_ID)).size).toBe(4096);

    await expect(driver.readDiskBytes(DISK_ID)).resolves.toBe(4096);
  },
  async checkCapture(kind: DiskFixture) {
    const ctx = await createDiskFixture(kind);

    await seedDisk(ctx.driver.storage);

    const driver = await runDiskReplay(ctx, 'captureDisk', () => {
      writeFileSync(ctx.driver.resolveDisk(DISK_ID), 'later');
    });

    await DISK_CALLS.captureDisk(driver);

    const path = await driver.storage.openPart(toStageKey(WORK_ID), 'disk');

    expect(readFileSync(path, 'utf8')).toBe('before');
  },
  async checkCommit(kind: DiskFixture) {
    const ctx = await createDiskFixture(kind);

    await seedDisk(ctx.driver.storage);

    await ctx.driver.captureDisk(DISK_ID, WORK_ID);

    const driver = await runDiskReplay(ctx, 'commitStage');

    await DISK_CALLS.commitStage(driver);

    const path = await driver.storage.openPart(CAPTURE_ID, 'disk');

    expect(readFileSync(path, 'utf8')).toBe('before');

    await expect(driver.storage.readPartState(toStageKey(WORK_ID), 'disk')).resolves.toBe(
      'missing',
    );
  },
  async checkRemoval(kind: DiskFixture) {
    const ctx = await createDiskFixture(kind);

    await seedFiles(ctx.driver.storage);

    const driver = await runDiskReplay(ctx, 'removeFiles');

    await DISK_CALLS.removeFiles(driver);

    await expect(driver.storage.readPartState(FILES_ID, 'disk')).resolves.toBe('missing');
  },
  async checkDiskRemoval(kind: DiskFixture) {
    const ctx = await createDiskFixture(kind);

    await seedFiles(ctx.driver.storage);

    await DISK_CALLS.createDisk(ctx.driver);

    const driver = await runDiskReplay(ctx, 'removeDisk');

    await expect(driver.readDiskBytes(DISK_ID)).resolves.toBeNull();

    await DISK_CALLS.removeDisk(driver);

    const source = await driver.storage.openPart(FILES_ID, 'disk');

    await expect(driver.readDiskBytes(DISK_ID)).resolves.toBeNull();

    expect(readFileSync(source, 'utf8')).toBe('source');
  },
  async checkSleepStage(kind: DiskFixture) {
    const ctx = await createDiskFixture(kind);

    await seedDisk(ctx.driver.storage);

    const stage = await DISK_CALLS.openStage(ctx.driver);

    writeFileSync(join(stage, 'mem'), 'memory');
    writeFileSync(join(stage, 'vmstate'), 'state');

    const driver = await runDiskReplay(ctx, 'openStage');
    const again = await DISK_CALLS.openStage(driver);

    expect(again).toBe(stage);
    expect(readFileSync(join(again, 'mem'), 'utf8')).toBe('memory');
    expect(readFileSync(join(again, 'vmstate'), 'utf8')).toBe('state');
  },
  async checkStart(kind: DiskFixture) {
    const ctx = await createDiskFixture(kind);

    await seedDisk(ctx.driver.storage);
    await seedFiles(ctx.driver.storage);

    await DISK_CALLS.captureDisk(ctx.driver);

    const ended = toTagged<WorkID>('7b1f3f0e-52f5-4c1b-8d83-6a9a4f0f2f11');

    await ctx.driver.captureDisk(DISK_ID, ended);

    const driver = await runDiskReplay(ctx, 'start');

    await expect(driver.storage.readPartState(toStageKey(ended), 'disk')).resolves.toBe('missing');

    await DISK_CALLS.start(driver);

    const captured = await driver.storage.openPart(toStageKey(WORK_ID), 'disk');
    const source = await driver.storage.openPart(FILES_ID, 'disk');

    expect(readFileSync(driver.resolveDisk(DISK_ID), 'utf8')).toBe('before');
    expect(readFileSync(captured, 'utf8')).toBe('before');
    expect(readFileSync(source, 'utf8')).toBe('source');
  },
  async checkSweep(kind: DiskFixture) {
    const ctx = await createDiskFixture(kind);

    await seedDisk(ctx.driver.storage);
    await seedFiles(ctx.driver.storage);

    await DISK_CALLS.captureDisk(ctx.driver);
    await DISK_CALLS.commitStage(ctx.driver);
    await DISK_CALLS.captureDisk(ctx.driver);

    const driver = await runDiskReplay(ctx, 'sweep');

    await expect(driver.storage.readPartState(FILES_ID, 'disk')).resolves.toBe('missing');

    const swept = await DISK_CALLS.sweep(driver);
    const captured = await driver.storage.openPart(toStageKey(WORK_ID), 'disk');
    const committed = await driver.storage.openPart(CAPTURE_ID, 'disk');

    expect(swept).toStrictEqual({ dropped: [], kept: [] });
    expect(readFileSync(driver.resolveDisk(DISK_ID), 'utf8')).toBe('before');
    expect(readFileSync(captured, 'utf8')).toBe('before');
    expect(readFileSync(committed, 'utf8')).toBe('before');
  },
  async checkMemoryMark(kind: DiskFixture, call: 'markMemoryUsed' | 'clearMemoryMark') {
    const ctx = await createDiskFixture(kind);

    await seedFiles(ctx.driver.storage);
    await prepareMemory(ctx, call);

    const driver = await runDiskReplay(ctx, call);
    const path = await driver.storage.openPart(FILES_ID, 'mem');

    expect(existsSync(`${path}.used`)).toBe(call === 'markMemoryUsed');

    await DISK_CALLS[call](driver);

    await expect(driver.isMemoryUsed(FILES_ID)).resolves.toBe(call === 'markMemoryUsed');

    expect(readFileSync(path, 'utf8')).toBe('memory');
  },
  async checkRead(
    kind: DiskFixture,
    call: 'resolveDisk' | 'readDiskBytes' | 'isMemoryUsed' | 'readRoom',
  ) {
    const ctx = await createDiskFixture(kind);

    await seedFiles(ctx.driver.storage);

    await ctx.driver.markMemoryUsed(FILES_ID);

    const driver = await runDiskReplay(ctx, call);
    const room = await driver.readRoom();

    expect(driver.resolveDisk(DISK_ID)).toBe(ctx.driver.storage.resolveImpPaths(DISK_ID).disk);

    await expect(driver.readDiskBytes(DISK_ID)).resolves.toBeNull();
    await expect(driver.isMemoryUsed(FILES_ID)).resolves.toBeTrue();

    expect(room.totalBytes).toBeGreaterThanOrEqual(room.freeBytes);
    expect(room.freeBytes).toBeGreaterThan(0);
  },
  async checkRetention(kind: DiskFixture) {
    const ctx = await createDiskFixture(kind);

    const storage = ctx.driver.storage;
    const disk = storage.resolveImpPaths(DISK_ID);
    const key = `${DISK_ID}/${CHECKPOINT_ID}`;

    await seedDisk(storage);
    await seedFiles(storage);

    await ctx.driver.captureDisk(DISK_ID, WORK_ID);

    const retention = await seedDiskRetention(ctx);

    const daemon = retention.daemon;
    const caller = daemon.buildRawClient(TEST_TOKEN);

    const first = await caller.system.gc({ orphans: true, waitSeconds: 25 });
    const second = await caller.system.gc({ orphans: true, waitSeconds: 25 });

    expect(retention.sweeps).toStrictEqual([
      ...retention.starts.map((live) => toLiveDuring(live, first.operationID)),
      ...retention.starts.map((live) => toLiveDuring(live, second.operationID)),
    ]);

    expect(readFileSync(retention.image, 'utf8')).toBe('image');
    expect(readFileSync(retention.template, 'utf8')).toBe('template');

    await expect(storage.readPartState(FILES_ID, 'disk')).resolves.toBe('present');
    await expect(storage.readPartState(key, 'disk')).resolves.toBe('present');
    await expect(storage.readPartState(toStageKey(WORK_ID), 'disk')).resolves.toBe('present');

    await withNamedImp(daemon.db, 'reed', daemon.impd.imps.destroyImp);

    expect(retention.removals).toStrictEqual([[{ id: CHECKPOINT_ID, key, isPinned: true }]]);

    await expect(storage.readPartState(key, 'disk')).resolves.toBe('present');

    expect(existsSync(disk.disk)).toBeFalse();
  },
  async checkParallelCapture(kind: DiskFixture) {
    const ctx = await createDiskFixture(kind);

    const storage = ctx.driver.storage;

    await seedDisk(storage);
    await seedFiles(storage);

    const pending = startRemoval(ctx);

    try {
      await pending.waiting.promise;

      await ctx.driver.captureDisk(DISK_ID, WORK_ID);
    } finally {
      pending.release.resolve();

      await pending.removing;
    }

    const captured = await storage.openPart(toStageKey(WORK_ID), 'disk');

    expect(readFileSync(captured, 'utf8')).toBe('before');
  },
};

async function seedFiles(storage: StorageBackend, name = 'disk.ext4') {
  await storage.writeArtifactTree(FILES_ID, (directory) => {
    writeFileSync(join(directory, name), 'source');
    writeFileSync(join(directory, 'mem'), 'memory');

    return Promise.resolve();
  });
}

async function seedDisk(storage: StorageBackend) {
  await storage.createImpDisk(DISK_ID, { kind: 'empty' });

  writeFileSync(storage.resolveImpPaths(DISK_ID).disk, 'before');
}

async function prepareMemory(
  ctx: Awaited<ReturnType<typeof createDiskFixture>>,
  call: 'markMemoryUsed' | 'clearMemoryMark',
) {
  if (call === 'clearMemoryMark') {
    await ctx.driver.markMemoryUsed(FILES_ID);
  }
}

// A clean-up is itself an open operation, so its sweep keeps what could be its stage.
function toLiveDuring(live: LiveStorage, cleanUpID: string | null): LiveStorage {
  invariant(cleanUpID !== null);

  return {
    ...live,
    openOperationIds: new Set([...live.openOperationIds, cleanUpID]),
    artifactKeys: new Set([...live.artifactKeys, buildStagedArtifactId('sleep', cleanUpID)]),
  };
}

function startRemoval(ctx: Awaited<ReturnType<typeof createDiskFixture>>) {
  const storage = ctx.driver.storage;
  const waiting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const root = ctx.resource.root;

  const block = async () => {
    waiting.resolve();

    await release.promise;
  };

  ctx.setCommand(async (args, options) => {
    if (args[1] === 'rename' && args[2] === `${root}/artifacts/${FILES_ID}`) {
      await block();
    }

    return ctx.command(args, options);
  });

  const removing =
    root === null
      ? storage.dropUnnamed(
          async () => {
            await block();

            return { ...LIVE, artifactKeys: new Set() };
          },
          { isDryRun: false, isOrphans: true },
        )
      : ctx.driver.removeFiles(FILES_ID);

  return { waiting, release, removing };
}
