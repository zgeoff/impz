import { listCheckpoints } from '../../platform/db/checkpoint-record';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { buildHistoryName } from './build-history-name';
import { removeCheckpointHistory } from './remove-checkpoint-history';
import type { SealedHistory } from './sealed-history-schema';
import { writeCheckpointHistory } from './write-checkpoint-history';

interface MarkedHistoryDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'openMoveSource' | 'writeArtifactTree' | 'removeArtifact'>;
  readonly artifacts: Pick<ArtifactService, 'commitStaged' | 'waitForSeals' | 'releaseArtifact'>;
  readonly diskBudget: Pick<DiskBudget, 'withGrowingRoom'>;
}

// Writes the history from the checkpoints under the mark, which the mark counted against the
// limit, after it lets go of the history the mark wrote before the stop.
export async function writeMarkedHistory(
  deps: Readonly<MarkedHistoryDeps>,
  request: Readonly<{ operationId: string; signal: AbortSignal; impId: string }>,
): Promise<SealedHistory | undefined> {
  await removeCheckpointHistory(deps, {
    operationId: request.operationId,
    name: buildHistoryName(request.operationId, 'mark'),
  });

  const listed = await listCheckpoints(deps.db, request.impId);

  return writeCheckpointHistory(deps, {
    ...request,
    name: buildHistoryName(request.operationId, 'seal'),
    checkpoints: listed.toReversed(),
  });
}
