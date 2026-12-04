import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { SleepMemoryRecord } from '../../vm/sleep/create-sleep-memory';
import type { MoveMode, StorageBackend } from '../../vm/storage/storage-backend';
import { countDataBytes } from './move-frames';
import { openMoveParts } from './open-move-parts';
import { removeMoveParts } from './remove-move-parts';

interface MoveBytesDeps {
  readonly db: ImpDatabase;
  readonly dataDir: string;
  readonly storage: Pick<StorageBackend, 'openMoveSource' | 'resolveImpPaths' | 'openPart'>;
}

// `zfs send -nP` only estimates a stream's size, so the ticket allows this
// much more.
const ESTIMATE_SLACK = 1.1;
const ESTIMATE_SLACK_BYTES = 64 * 1024 * 1024;

export async function countMoveBytes(
  deps: MoveBytesDeps,
  imp: ImpRecord,
  mode: MoveMode,
  memory: SleepMemoryRecord | null,
): Promise<number> {
  const warm =
    memory === null
      ? null
      : {
          meta: memory.meta,
          isDriveIncluded: true,
          vmstate: memory.vmstate,
          memFile: memory.memFile,
        };

  const opened = await openMoveParts(deps, { imp, mode, isImageIncluded: true, warm });

  try {
    let bytes = 0;

    for (const part of opened.parts) {
      if (part.kind === 'file') {
        bytes += await countDataBytes(part.path);
      }
    }

    if (opened.estimateBytes !== null) {
      bytes += Math.ceil(opened.estimateBytes * ESTIMATE_SLACK) + ESTIMATE_SLACK_BYTES;
    }

    return bytes;
  } finally {
    await removeMoveParts(opened);
  }
}
