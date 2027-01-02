import { expect } from 'bun:test';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { buildDiskStages } from '../../vm/storage/build-disk-stages';
import { buildSleepStageKey } from '../../vm/storage/build-sleep-stage-key';
import { toStageKey } from '../../vm/storage/to-stage-key';
import { createZfsCommands } from '../../vm/storage/zfs/zfs-commands';
import { CAPTURE_ID, DISK_ID, ENDED_WORK_ID, FILES_ID, WORK_ID } from './constants';
import type { createDiskFixture } from './create-disk-fixture';
import type { DiskCall } from './types';

type Fixture = Awaited<ReturnType<typeof createDiskFixture>>;

export const diskEffects = {
  async start(ctx) {
    const storage = ctx.driver.storage;

    const work = await storage.openPart(toStageKey(WORK_ID), 'disk');
    const files = await storage.openPart(FILES_ID, 'disk');

    expect({
      ended: await storage.readPartState(toStageKey(ENDED_WORK_ID), 'disk'),
      work: readFileSync(work, 'utf8'),
      source: readFileSync(files, 'utf8'),
      disk: readFileSync(ctx.driver.resolveDisk(DISK_ID), 'utf8'),
    }).toStrictEqual({ ended: 'missing', work: 'before', source: 'source', disk: 'before' });
  },
  async stageDisk(ctx, result) {
    const root = ctx.resource.root;
    const file = root === null ? 'disk.ext4' : 'rootfs.ext4';
    const paths = buildDiskStages(join(ctx.resource.dataDir, 'staging'), WORK_ID);
    const path = join(paths.stage, file);

    const identity =
      root === null
        ? statSync(path, { bigint: true }).ino.toString()
        : await createZfsCommands(ctx.command).readGUID(
            buildDiskStages(`${root}/staging`, WORK_ID).stage,
          );

    invariant(identity !== null);

    expect({ mark: result, bytes: readFileSync(path, 'utf8') }).toStrictEqual({
      mark: identity,
      bytes: 'source',
    });
  },
  swapDisk(ctx, result) {
    const file = ctx.resource.root === null ? 'disk.ext4' : 'rootfs.ext4';
    const paths = buildDiskStages(join(ctx.resource.dataDir, 'staging'), WORK_ID);

    expect({
      result,
      disk: readFileSync(ctx.driver.resolveDisk(DISK_ID), 'utf8'),
      saved: readFileSync(join(paths.old, file), 'utf8'),
    }).toStrictEqual({
      result: { kind: 'swapped', diskBytes: 6, needsFiles: ctx.resource.root !== null },
      disk: 'source',
      saved: 'before',
    });
  },
  dropStage(ctx) {
    const paths = buildDiskStages(join(ctx.resource.dataDir, 'staging'), WORK_ID);

    expect({
      old: existsSync(paths.old),
      stage: existsSync(paths.stage),
      disk: readFileSync(ctx.driver.resolveDisk(DISK_ID), 'utf8'),
    }).toStrictEqual({ old: false, stage: false, disk: 'source' });
  },
  createDisk(ctx, result) {
    expect(result).toStrictEqual({ diskBytes: 6, needsFiles: ctx.resource.root !== null });
  },
  growDisk(ctx) {
    expect(statSync(ctx.driver.resolveDisk(DISK_ID)).size).toBe(4096);
  },
  async captureDisk(ctx) {
    const captured = await ctx.driver.storage.openPart(toStageKey(WORK_ID), 'disk');

    expect(readFileSync(captured, 'utf8')).toBe('before');
  },
  async commitStage(ctx) {
    const storage = ctx.driver.storage;

    const committed = await storage.openPart(CAPTURE_ID, 'disk');

    expect({
      bytes: readFileSync(committed, 'utf8'),
      stage: await storage.readPartState(toStageKey(WORK_ID), 'disk'),
    }).toStrictEqual({ bytes: 'before', stage: 'missing' });
  },
  removeFiles: checkRemoval,
  sweep: checkRemoval,
  removeDisk(ctx) {
    expect(existsSync(ctx.driver.resolveDisk(DISK_ID))).toBeFalse();
  },
  async openStage(ctx, result) {
    const key = buildSleepStageKey(DISK_ID, WORK_ID);

    const memory = await ctx.driver.storage.openPart(key, 'mem');
    const state = await ctx.driver.storage.openPart(key, 'vmstate');

    expect({
      path: result,
      memory: readFileSync(memory, 'utf8'),
      state: readFileSync(state, 'utf8'),
    }).toStrictEqual({ path: dirname(memory), memory: 'memory', state: 'state' });
  },
  markMemoryUsed: (ctx) => checkMark(ctx, true),
  clearMemoryMark: (ctx) => checkMark(ctx, false),
  resolveDisk(ctx, result) {
    expect(result).toBe(ctx.driver.storage.resolveImpPaths(DISK_ID).disk);
  },
  readDiskBytes(_ctx, result) {
    expect(result).toBeNull();
  },
  isMemoryUsed(_ctx, result) {
    expect(result).toBeTrue();
  },
  readRoom(_ctx, result) {
    const room = z
      .strictObject({ freeBytes: z.number().positive(), totalBytes: z.number() })
      .parse(result);

    expect(room.totalBytes).toBeGreaterThanOrEqual(room.freeBytes);
  },
} satisfies Record<DiskCall, (ctx: Fixture, result: unknown) => void | Promise<void>>;

async function checkRemoval(ctx: Fixture) {
  await expect(ctx.driver.storage.readPartState(FILES_ID, 'disk')).resolves.toBe('missing');
}

async function checkMark(ctx: Fixture, used: boolean) {
  const memory = await ctx.driver.storage.openPart(FILES_ID, 'mem');

  expect(existsSync(`${memory}.used`)).toBe(used);
}
