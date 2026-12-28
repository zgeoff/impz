import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { getErrorMessage } from '@impz/shared';
import { toTagged } from '@zgeoff/std';
import type { StageMark, Swap } from '../../../core/drivers/disk/types';
import { buildDiskStages } from '../build-disk-stages';
import { DISK_TIMEOUT_MS } from '../constants';
import { diskDeadline } from '../disk-deadline';
import { pickDiskSwap } from '../pick-disk-swap';
import type { DiskStages } from '../storage-backend';
import type { ZfsCommands } from './zfs-commands';

interface ZfsStageContext {
  readonly zfs: ZfsCommands;
  readonly runSerial: <T>(task: () => Promise<T>) => Promise<T>;
  readonly staging: string;
  readonly rootfsFile: string;
  readonly readOrigin: (key: string) => Promise<string>;
  readonly setupMount: (name: string, directory: string) => Promise<void>;
  readonly removeMount: (directory: string) => Promise<void>;
  readonly removeStageMounts: (name: string) => Promise<void>;
  readonly removeDiskStage: (name: string) => Promise<void>;
  readonly startReclaim: () => void;
  readonly buildDiskName: (id: string) => string;
  readonly buildDiskDir: (id: string) => string;
  readonly buildStagingDir: (name: string) => string;
  readonly writeToDisk: (paths: readonly string[]) => Promise<void>;
  readonly renameFetchedDisk: (target: string, directory: string) => void;
}

export function createZfsDiskStages(ctx: ZfsStageContext): DiskStages {
  const zfs = ctx.zfs;

  const readSize = (directory: string) => {
    const file = lstatSync(join(directory, ctx.rootfsFile));

    if (!file.isFile()) {
      throw new Error(`invalid disk in ${directory}`);
    }

    return file.size;
  };

  const prepareStage = async (stage: string) => {
    const directory = ctx.buildStagingDir(stage);

    await ctx.setupMount(stage, directory);

    ctx.renameFetchedDisk(stage, directory);

    readSize(directory);

    await ctx.writeToDisk([join(directory, ctx.rootfsFile), directory]);
  };

  const readSwap = async (id: string, old: string, mark: string, why: string): Promise<Swap> => {
    const disk = ctx.buildDiskName(id);

    const guid = await zfs.readGUID(disk);

    if (guid === null) {
      return { kind: 'unsettled', why };
    }

    if (guid !== mark && (await zfs.readGUID(old)) !== null) {
      return { kind: 'unsettled', why: `conflicting previous disk ${old}` };
    }

    const directory = ctx.buildDiskDir(id);

    await ctx.setupMount(disk, directory);

    const diskBytes = readSize(directory);

    return guid === mark
      ? { kind: 'swapped', diskBytes, needsFiles: true }
      : { kind: 'unchanged', why };
  };

  const runSwap = async (id: string, work: string, mark: string): Promise<Swap> => {
    const disk = ctx.buildDiskName(id);
    const paths = buildDiskStages(ctx.staging, work);
    const stage = paths.stage;
    const old = paths.old;

    const live = await zfs.readGUID(disk);
    const staged = await zfs.readGUID(stage);

    const action = pickDiskSwap(live, staged, mark);

    if (action !== 'replace' && action !== 'install') {
      return readSwap(id, old, mark, `missing or replaced disk stage ${stage}`);
    }

    if (action === 'replace' && (await zfs.readGUID(old)) !== null) {
      return { kind: 'unsettled', why: `conflicting previous disk ${old}` };
    }

    await prepareStage(stage);

    try {
      await ctx.removeStageMounts(stage);

      if (action === 'replace') {
        const previous = ctx.buildDiskDir(id);

        await ctx.setupMount(disk, previous);
        await ctx.removeMount(previous);
        await zfs.rename(disk, old);
      }

      await zfs.rename(stage, disk);
    } catch (error) {
      if ((await zfs.readGUID(disk)) === null && (await zfs.readGUID(old)) !== null) {
        try {
          await ctx.removeStageMounts(old);
          await zfs.rename(old, disk);
        } catch (repairError) {
          return readSwap(id, old, mark, getErrorMessage(repairError));
        }
      }

      return readSwap(id, old, mark, getErrorMessage(error));
    }

    return readSwap(id, old, mark, `could not install ${stage}`);
  };

  return {
    stageDisk: (work, files) =>
      ctx.runSerial(async () => {
        const paths = buildDiskStages(ctx.staging, work);
        const stage = paths.stage;
        const old = paths.old;

        const origin = await ctx.readOrigin(files);

        if ((await zfs.readGUID(old)) !== null) {
          throw new Error(`cannot restage after moving the old disk to ${old}`);
        }

        await ctx.removeDiskStage(stage);

        try {
          await zfs.clone(origin, stage);

          await prepareStage(stage);

          const guid = await zfs.readGUID(stage);

          if (guid === null) {
            throw new Error(`missing disk stage ${stage}`);
          }

          return toTagged<StageMark>(guid);
        } catch (error) {
          await diskDeadline.run(AbortSignal.timeout(DISK_TIMEOUT_MS), async () => {
            await ctx.removeDiskStage(stage);

            ctx.startReclaim();
          });

          throw error;
        }
      }),
    swapDisk: (id, work, mark) => ctx.runSerial(() => runSwap(id, work, mark)),
    dropStage: async (work) => {
      const paths = buildDiskStages(ctx.staging, work);

      await ctx.runSerial(async () => {
        await ctx.removeDiskStage(paths.stage);
        await ctx.removeDiskStage(paths.old);
      });

      ctx.startReclaim();
    },
  };
}
