import { getErrorMessage } from '@impz/shared';
import { listCheckpoints } from '../../platform/db/checkpoint-record';
import type { ImpDatabase } from '../../platform/db/open-database';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import type { EarlyHistory } from './early-history-schema';
import { isSameCheckpointList } from './is-same-checkpoint-list';
import { removeCheckpointHistory } from './remove-checkpoint-history';
import { writeCheckpointHistory } from './write-checkpoint-history';

interface EarlyHistoryDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'openMoveSource' | 'writeArtifactTree' | 'removeArtifact'>;
  readonly artifacts: Pick<ArtifactService, 'commitStaged' | 'waitForSeals' | 'releaseArtifact'>;
  readonly diskBudget: Pick<DiskBudget, 'withGrowingRoom'>;
}

// Writes the history while the imp may still run and its checkpoints may change. When the write
// fails and the checkpoints changed under it, it leaves nothing and returns undefined; when they
// did not, it throws, so a refusal comes before the imp stops.
export async function writeEarlyHistory(
  deps: Readonly<EarlyHistoryDeps>,
  request: Readonly<{ operationId: string; signal: AbortSignal; impId: string }>,
): Promise<EarlyHistory | undefined> {
  const listed = await listCheckpoints(deps.db, request.impId);

  const checkpoints = listed.toReversed();
  const checkpointIds = checkpoints.map((checkpoint) => checkpoint.id);

  try {
    const history = await writeCheckpointHistory(deps, { ...request, checkpoints });

    return { checkpointIds, ...(history !== undefined && { history }) };
  } catch (error) {
    const current = await listCheckpoints(deps.db, request.impId);

    const currentIds = current.toReversed().map((checkpoint) => checkpoint.id);

    if (request.signal.aborted || isSameCheckpointList(checkpointIds, currentIds)) {
      throw error;
    }

    getImpdLogger('move').info(
      '{impId}: the checkpoints changed while their history was written, so the history is written once the imp stops: {error}',
      { impId: request.impId, error: getErrorMessage(error) },
    );

    await removeCheckpointHistory(deps, request.operationId);

    return undefined;
  }
}
