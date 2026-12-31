import { rmSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { toTagged } from '@zgeoff/std';
import type { SavedFiles, WriteStage } from '../../core/files/types';
import { isRefused } from '../../core/tables/refused';
import type { FilesID, ImpID } from '../../core/tables/types';
import { ImpdError } from '../../platform/errors/impd-error';
import { writeChangedBlocks } from '../../vm/storage/write-changed-blocks';
import type { ResticSnapshot } from './restic';
import type { RestorableDisk, RestorableImp, RestoredFilesDeps } from './types';

interface RestoredCheckpoint {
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

  // the imp is still here, and a checkpoint can be in the list of one imp only
  readonly isOriginalHere: boolean;
}

// Holds each of the imp's files that is still here, and downloads the others: its checkpoints, oldest
// first, and then its disk. Each download is written over a clone of the one before it, so they share
// every block that they shared where they came from.
export async function createRestoredFiles(
  deps: RestoredFilesDeps,
  options: RestoredFilesOptions,
): Promise<RestoredFiles> {
  const imp = options.imp;
  const checkpoints: RestoredCheckpoint[] = [];

  for (const checkpoint of imp.checkpoints) {
    const saved = checkpoint.disk;
    const savedID = toTagged<FilesID>(saved.id);
    const local = options.isOriginalHere ? 'other' : await readLocal(deps, savedID, 'checkpoint');

    const created = await createRestoredDisk(deps, options, {
      saved,
      savedID: local === 'other' ? null : savedID,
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

  const diskID = toTagged<FilesID>(imp.disk.id);

  const local = await readLocal(deps, diskID, 'backup');

  const disk = await createRestoredDisk(deps, options, {
    saved: imp.disk,
    savedID: local === 'same' ? diskID : null,
    base: checkpoints.at(-1)?.id,
    request: { kind: 'backup' },
  });

  return { checkpoints, disk };
}

type NewFiles = Parameters<RestoredFilesDeps['files']['createFiles']>[0];

// What this host has under the ID. Files that lost their disk count as other files.
async function readLocal(
  deps: RestoredFilesDeps,
  id: FilesID,
  kind: NewFiles['kind'],
): Promise<'none' | 'other' | 'same'> {
  const [local] = await deps.files.listFiles({ id });

  if (local === undefined) {
    return 'none';
  }

  return local.kind === kind && !local.isMissing ? 'same' : 'other';
}

interface RestoredDisk {
  readonly saved: RestorableDisk;

  // tried first; null when the files here must get an ID of their own
  readonly savedID: FilesID | null;
  readonly base: FilesID | undefined;
  readonly request: Omit<NewFiles, 'hold' | 'base' | 'roomBytes'>;
}

// The saved ID can't be had: a clean-up is removing those files or just did, or an old backup wrote
// an ID that no new files may have.
const TAKEN_ID_CODES: ReadonlySet<string> = new Set([
  'FILES_DIFFER',
  'FILES_MISSING',
  'FILES_REMOVING',
]);

async function createRestoredDisk(
  deps: RestoredFilesDeps,
  options: RestoredFilesOptions,
  input: RestoredDisk,
): Promise<Pick<SavedFiles, 'id' | 'diskBytes'>> {
  const saved = input.saved;
  const savedID = input.savedID;
  const base = input.base;
  const directory = dirname(saved.path);
  const scratch = join(options.workDir, directory);

  const request: NewFiles = {
    ...input.request,
    hold: deps.restoreHold,
    ...(base !== undefined && { base }),

    // the download and the copy that keeps it are on the disk at once
    roomBytes: saved.usedBytes === null ? saved.diskBytes : 2 * saved.usedBytes,
  };

  const download: WriteStage = async (stage) => {
    try {
      await deps.restic.restore(options.point.id, join(options.base, directory), scratch, []);

      // with no disk before it, there is no file to write over yet
      const target = await open(stage.disk, 'a');

      await target.close();

      await writeChangedBlocks(join(options.workDir, saved.path), stage.disk);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  };

  const named =
    savedID === null ? null : await deps.files.createFiles({ ...request, id: savedID }, download);

  const created =
    named === null || (isRefused(named) && TAKEN_ID_CODES.has(named.code))
      ? await deps.files.createFiles(request, download)
      : named;

  if (isRefused(created)) {
    throw new ImpdError(created.code, { message: created.message });
  }

  return created;
}
