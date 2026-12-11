import { listCheckpoints } from '../../platform/db/checkpoint-record';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { removeEarlyHistory } from './remove-early-history';
import type { SealedHistory } from './sealed-history-schema';
import { writeCheckpointHistory } from './write-checkpoint-history';

interface MarkedHistoryDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'openMoveSource' | 'writeArtifactTree' | 'removeArtifact'>;
  readonly artifacts: Pick<ArtifactService, 'commitStaged' | 'waitForSeals' | 'releaseArtifact'>;
  readonly diskBudget: Pick<DiskBudget, 'withGrowingRoom'>;
  readonly readRetention: () => () => Promise<void>;
}

// Writes the history from the checkpoints under the mark, once the history written before the
// stop is gone, since it shares that history's artifact ID.
export async function writeMarkedHistory(
  deps: Readonly<MarkedHistoryDeps>,
  request: Readonly<{ operationId: string; signal: AbortSignal; impId: string }>,
): Promise<SealedHistory | undefined> {
  await removeEarlyHistory(deps, request.operationId);

  const listed = await listCheckpoints(deps.db, request.impId);

  return writeCheckpointHistory(deps, { ...request, checkpoints: listed.toReversed() });
}
