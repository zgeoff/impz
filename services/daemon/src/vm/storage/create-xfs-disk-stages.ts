import { linkSync, lstatSync, mkdirSync, rmSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { getErrorMessage } from '@impz/shared';
import { toTagged } from '@zgeoff/std';
import type { StageMark, Swap } from '../../core/drivers/disk/types';
import { buildDiskStages } from './build-disk-stages';
import { pickDiskSwap } from './pick-disk-swap';
import type { DiskStages } from './storage-backend';

interface XfsStageContext {
  readonly dataDir: string;
  readonly cloneFile: (source: string, target: string) => Promise<void>;
  readonly resolveSource: (key: string) => string;
  readonly resolveDisk: (id: string) => string;
  readonly writeToDisk: (paths: readonly string[]) => void;
}

export function createXfsDiskStages(ctx: XfsStageContext): DiskStages {
  const root = join(ctx.dataDir, 'staging');

  const resolveStages = (work: string) => {
    const paths = buildDiskStages(root, work);

    for (const path of [root, paths.stage, paths.old]) {
      const entry = lstatSync(path, { throwIfNoEntry: false });

      if (entry !== undefined && !entry.isDirectory()) {
        throw new Error(`invalid disk staging directory ${path}`);
      }
    }

    return paths;
  };

  const readSwap = (disk: string, work: string, mark: string, why: string): Swap => {
    const paths = resolveStages(work);
    const file = readFile(disk);

    if (file === null) {
      return { kind: 'unsettled', why };
    }

    if (file.mark !== mark) {
      const previous = readFile(join(paths.old, 'disk.ext4'));

      if (previous !== null && previous.mark !== file.mark) {
        return { kind: 'unsettled', why: `conflicting previous disk ${paths.old}` };
      }

      return { kind: 'unchanged', why };
    }

    if (readFile(join(paths.stage, 'inode'))?.mark !== mark) {
      return { kind: 'unsettled', why: `lost disk identity for ${work}` };
    }

    ctx.writeToDisk([dirname(disk), dirname(dirname(disk)), ctx.dataDir]);

    return { kind: 'swapped', diskBytes: file.bytes, needsFiles: false };
  };

  return {
    stageDisk: async (work, files) => {
      const paths = resolveStages(work);
      const stage = paths.stage;
      const old = paths.old;
      const source = ctx.resolveSource(files);
      const path = join(stage, 'disk.ext4');

      if (lstatSync(old, { throwIfNoEntry: false }) !== undefined || readFile(source) === null) {
        throw new Error(`cannot stage ${files} for ${work}`);
      }

      rmSync(stage, { recursive: true, force: true });

      try {
        mkdirSync(stage, { recursive: true });

        await ctx.cloneFile(source, path);

        const file = readFile(path);

        if (file === null) {
          throw new Error(`missing disk stage ${path}`);
        }

        // XFS can reuse an inode number as soon as the last link goes away.
        linkSync(path, join(stage, 'inode'));

        ctx.writeToDisk([path, stage, root, ctx.dataDir]);

        return toTagged<StageMark>(file.mark);
      } catch (error) {
        rmSync(stage, { recursive: true, force: true });
        throw error;
      }
    },
    swapDisk: async (id, work, mark) => {
      const paths = resolveStages(work);
      const stage = paths.stage;
      const old = paths.old;
      const disk = ctx.resolveDisk(id);
      const staged = join(stage, 'disk.ext4');
      const previous = join(old, 'disk.ext4');
      const live = readFile(disk);
      const action = pickDiskSwap(live?.mark ?? null, readFile(staged)?.mark ?? null, mark);

      if (action !== 'replace' && action !== 'install') {
        return readSwap(disk, work, mark, `missing or replaced disk stage ${stage}`);
      }

      if (readFile(join(stage, 'inode'))?.mark !== mark) {
        return { kind: 'unsettled', why: `lost disk identity for ${work}` };
      }

      try {
        if (live === null) {
          mkdirSync(dirname(disk), { recursive: true });
        } else {
          mkdirSync(old, { recursive: true });

          const saved = readFile(previous);

          if (saved === null) {
            linkSync(disk, previous);
          } else if (saved.mark !== live.mark) {
            return { kind: 'unsettled', why: `conflicting previous disk ${previous}` };
          }

          ctx.writeToDisk([old, root]);
        }

        await rename(staged, disk);
      } catch (error) {
        return readSwap(disk, work, mark, getErrorMessage(error));
      }

      return readSwap(disk, work, mark, `could not install ${staged}`);
    },
    dropStage: async (work) => {
      const paths = resolveStages(work);

      await rm(paths.stage, { recursive: true, force: true });
      await rm(paths.old, { recursive: true, force: true });
    },
  };
}

function readFile(path: string) {
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });

  if (file === undefined) {
    return null;
  }

  if (!file.isFile()) {
    throw new Error(`invalid disk file ${path}`);
  }

  return { mark: file.ino.toString(), bytes: Number(file.size) };
}
