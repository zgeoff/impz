import { rmSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { toTagged } from '@zgeoff/std';
import type { SavedFiles } from '../../core/files/types';
import { isRefused } from '../../core/tables/refused';
import type { FilesID, ImpID } from '../../core/tables/types';
import { ImpdError } from '../../platform/errors/impd-error';
import { writeChangedBlocks } from '../../vm/storage/write-changed-blocks';
import type { ResticSnapshot } from './restic';
import type { RestorableDisk, RestorableImp, RestoredFilesDeps } from './types';

export interface RestoredCheckpoint {
  readonly id: FilesID;
  readonly label: string | null;
}

interface RestoredFiles {
  // oldest first
  readonly checkpoints: readonly RestoredCheckpoint[];
  readonly disk: Pick<SavedFiles, 'id' | 'diskBytes'>;
}

interface RestoredFilesOptions {
  readonly point: ResticSnapshot;
  readonly base: string;
  readonly imp: RestorableImp;
  readonly workDir: string;
}

// Downloads the imp's checkpoints, oldest first, and then its disk, into saved files under the
// restore's hold. Each is written over a clone of the one before it, so they share every block that
// they shared where they came from.
export async function createRestoredFiles(
  deps: RestoredFilesDeps,
  options: RestoredFilesOptions,
): Promise<RestoredFiles> {
  const imp = options.imp;
  const checkpoints: RestoredCheckpoint[] = [];

  for (const checkpoint of imp.checkpoints) {
    const saved = checkpoint.disk;

    const created = await createRestoredDisk(deps, options, {
      saved,
      base: checkpoints.at(-1)?.id,
      request: {
        kind: 'checkpoint',
        id: toTagged<FilesID>(`cp-${Bun.randomUUIDv7('hex')}`),
        createdAtMs: saved.createdAtMs,
        diskBytes: saved.diskBytes,
        ...(saved.origin !== null && {
          origin: toTagged<ImpID>(saved.origin),
          wasPending: saved.wasPending,
        }),
      },
    });

    checkpoints.push({ id: created.id, label: checkpoint.label });
  }

  const disk = await createRestoredDisk(deps, options, {
    saved: imp.disk,
    base: checkpoints.at(-1)?.id,
    request: { kind: 'backup' },
  });

  return { checkpoints, disk };
}

type NewFiles = Parameters<RestoredFilesDeps['files']['createFiles']>[0];

interface RestoredDisk {
  readonly saved: RestorableDisk;
  readonly base: FilesID | undefined;
  readonly request: Omit<NewFiles, 'hold' | 'base' | 'roomBytes'>;
}

async function createRestoredDisk(
  deps: RestoredFilesDeps,
  options: RestoredFilesOptions,
  input: RestoredDisk,
): Promise<Pick<SavedFiles, 'id' | 'diskBytes'>> {
  const saved = input.saved;
  const base = input.base;
  const directory = dirname(saved.path);
  const scratch = join(options.workDir, directory);

  const created = await deps.files.createFiles(
    {
      ...input.request,
      hold: deps.restoreHold,
      ...(base !== undefined && { base }),

      // the download and the copy that keeps it are on the disk at once
      roomBytes: saved.usedBytes === null ? saved.diskBytes : 2 * saved.usedBytes,
    },
    async (stage) => {
      try {
        await deps.restic.restore(options.point.id, join(options.base, directory), scratch, []);

        // with no disk before it, there is no file to write over yet
        const target = await open(stage.disk, 'a');

        await target.close();

        await writeChangedBlocks(join(options.workDir, saved.path), stage.disk);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
  );

  if (isRefused(created)) {
    throw new ImpdError(created.code, { message: created.message });
  }

  return created;
}
