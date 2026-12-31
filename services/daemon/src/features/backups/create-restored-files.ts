import { rmSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { toTagged } from '@zgeoff/std';
import type { SavedFiles } from '../../core/files/types';
import { isRefused } from '../../core/tables/refused';
import type { FilesID, ImpID } from '../../core/tables/types';
import { checkpointsCopyPart } from '../../platform/db/checkpoint-record';
import { ImpdError } from '../../platform/errors/impd-error';
import { writeChangedBlocks } from '../../vm/storage/write-changed-blocks';
import type { ManifestImp } from './backup-manifest';
import type { ResticSnapshot } from './restic';
import type { RestoredFilesDeps } from './types';

export interface RestoredCheckpoint {
  readonly id: FilesID;
  readonly saved: ManifestImp['checkpoints'][number];
}

interface RestoredFiles {
  // oldest first
  readonly checkpoints: readonly RestoredCheckpoint[];
  readonly disk: Pick<SavedFiles, 'id' | 'diskBytes'>;
}

interface RestoredFilesOptions {
  readonly point: ResticSnapshot;
  readonly base: string;
  readonly imp: ManifestImp;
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

  for (const saved of checkpointsCopyPart.pick('kept', imp.checkpoints).value ?? []) {
    const created = await createRestoredDisk(deps, options, {
      saved,
      base: checkpoints.at(-1)?.id,
      request: {
        kind: 'checkpoint',
        id: toTagged<FilesID>(`cp-${Bun.randomUUIDv7('hex')}`),
        createdAtMs: saved.createdAt.getTime(),
        diskBytes: saved.diskBytes,
        ...(saved.identity !== undefined && {
          origin: toTagged<ImpID>(saved.identity.origin),
          wasPending: saved.identity.wasPending,
        }),
      },
    });

    checkpoints.push({ id: created.id, saved });
  }

  const disk = await createRestoredDisk(deps, options, {
    saved: imp,
    base: checkpoints.at(-1)?.id,
    request: { kind: 'backup' },
  });

  return { checkpoints, disk };
}

type NewFiles = Parameters<RestoredFilesDeps['files']['createFiles']>[0];

interface RestoredDisk {
  readonly saved: Pick<ManifestImp, 'disk' | 'diskBytes' | 'usedBytes'>;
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
  const directory = dirname(saved.disk);
  const scratch = join(options.workDir, directory);

  const created = await deps.files.createFiles(
    {
      ...input.request,
      hold: deps.restoreHold,
      ...(base !== undefined && { base }),

      // the download and the copy that keeps it are on the disk at once
      roomBytes: saved.usedBytes === undefined ? saved.diskBytes : 2 * saved.usedBytes,
    },
    async (stage) => {
      try {
        await deps.restic.restore(options.point.id, join(options.base, directory), scratch, []);

        // with no disk before it, there is no file to write over yet
        const target = await open(stage.disk, 'a');

        await target.close();

        await writeChangedBlocks(join(options.workDir, saved.disk), stage.disk);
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
