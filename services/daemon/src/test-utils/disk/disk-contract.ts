import { expect } from 'bun:test';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { toStageKey } from '../../vm/storage/artifacts/to-stage-key';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import {
  CAPTURE_ID,
  CHECKPOINT_ID,
  DISK_ID,
  FILES_ID,
  LIVE,
  REPLAY_ID,
  WORK_ID,
} from './constants';
import { createDiskFixture } from './create-disk-fixture';
import { DISK_CALLS } from './disk-calls';
import { runDiskReplay } from './run-disk-replay';
import { seedDiskRetention } from './seed-disk-retention';
import type { DiskFixture } from './types';

export const diskContract = {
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

    await storage.createImpDisk(REPLAY_ID, { kind: 'empty' });
    await ctx.driver.captureDisk(DISK_ID, WORK_ID);

    const retention = await seedDiskRetention(ctx);

    const daemon = retention.daemon;

    await daemon.client.system.gc({ orphans: true });
    await daemon.client.system.gc({ orphans: true });

    expect(retention.sweeps).toStrictEqual([...retention.starts, ...retention.starts]);
    expect(readFileSync(retention.image, 'utf8')).toBe('image');
    expect(readFileSync(retention.template, 'utf8')).toBe('template');
    expect(existsSync(storage.resolveImpPaths(REPLAY_ID).disk)).toBeTrue();

    await expect(storage.readPartState(FILES_ID, 'disk')).resolves.toBe('present');
    await expect(storage.readPartState(key, 'disk')).resolves.toBe('present');
    await expect(storage.readPartState(toStageKey(WORK_ID), 'disk')).resolves.toBe('present');

    await daemon.impd.imps.destroyImp({ kind: 'name', name: 'reed' });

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

async function seedFiles(storage: StorageBackend) {
  await storage.writeArtifactTree(FILES_ID, (directory) => {
    writeFileSync(join(directory, 'disk.ext4'), 'source');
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
          { ...LIVE, artifactKeys: new Set() },
          { isDryRun: false, isOrphans: true, beforeDrop: block },
        )
      : ctx.driver.removeFiles(FILES_ID);

  return { waiting, release, removing };
}
