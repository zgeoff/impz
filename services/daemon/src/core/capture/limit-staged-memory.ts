import { closeSync, constants, fchmodSync, fchownSync, openSync } from 'node:fs';
import { IMPD_USER } from '../../platform/process/impd-user';
import { buildSleepStageKey } from '../../vm/storage/build-sleep-stage-key';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { MemoryCaptureParamsSchema } from './memory-capture-params';

interface StagedMemory {
  readonly operationID: string;
  readonly memory: unknown;
}

// Leaves the memory that a capture staged readable by impd's own user only. The user that a jailed
// VM runs as wrote the files, so a link in their place is refused.
export async function limitStagedMemory(
  storage: Pick<StorageBackend, 'openPart'>,
  staged: StagedMemory,
): Promise<void> {
  const params = MemoryCaptureParamsSchema.parse(staged.memory);
  const stageKey = buildSleepStageKey(params.impId, staged.operationID);

  for (const part of ['vmstate', 'mem'] as const) {
    const path = await storage.openPart(stageKey, part);

    const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);

    try {
      fchownSync(file, IMPD_USER.uid, IMPD_USER.gid);
      fchmodSync(file, 0o600);
    } finally {
      closeSync(file);
    }
  }
}
