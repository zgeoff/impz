import { getErrorMessage } from '@impz/shared';
import { match } from 'ts-pattern';
import { listCheckpoints } from '../../platform/db/checkpoint-record';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { buildCheckpointLimitError } from './build-checkpoint-limit-error';
import { buildHistoryName } from './build-history-name';
import type { EarlyHistory } from './early-history-schema';
import { pickEarlyHistoryFailure } from './pick-early-history-failure';
import { removeCheckpointHistory } from './remove-checkpoint-history';
import { writeCheckpointHistory } from './write-checkpoint-history';

interface EarlyHistoryDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'openMoveSource' | 'writeArtifactTree' | 'removeArtifact'>;
  readonly artifacts: Pick<ArtifactService, 'commitStaged' | 'waitForSeals' | 'releaseArtifact'>;
  readonly diskBudget: Pick<DiskBudget, 'withGrowingRoom'>;
}

interface EarlyHistoryRequest {
  readonly operationId: string;
  readonly signal: AbortSignal;
  readonly impId: string;
  readonly maxCheckpoints: number;
}

export type EarlyHistoryOutcome =
  | { readonly kind: 'written'; readonly early: EarlyHistory }
  | { readonly kind: 'refused'; readonly error: ImpdError }
  | { readonly kind: 'discarded' };

// Writes the history while the imp may still run and its checkpoints may change. A refusal for
// room or for the count comes back before the imp stops; any other failure leaves nothing behind
// and the history to the seal.
export async function writeEarlyHistory(
  deps: Readonly<EarlyHistoryDeps>,
  request: Readonly<EarlyHistoryRequest>,
): Promise<EarlyHistoryOutcome> {
  const listed = await listCheckpoints(deps.db, request.impId);

  if (listed.length > request.maxCheckpoints) {
    return {
      kind: 'refused',
      error: buildCheckpointLimitError(listed.length, request.maxCheckpoints),
    };
  }

  const checkpoints = listed.toReversed();
  const name = buildHistoryName(request.operationId, 'mark');

  try {
    const history = await writeCheckpointHistory(deps, { ...request, name, checkpoints });

    return {
      kind: 'written',
      early: {
        checkpointIds: checkpoints.map((checkpoint) => checkpoint.id),
        ...(history !== undefined && { history }),
      },
    };
  } catch (error) {
    // a cancel ends the start
    if (request.signal.aborted) {
      throw error;
    }

    return await match(pickEarlyHistoryFailure(error))
      .with({ kind: 'refused' }, (refused) => Promise.resolve(refused))
      .with({ kind: 'discarded' }, async (discarded) => {
        getImpdLogger('move').info(
          '{impId}: the history written before the stop failed, so the seal writes it once the imp stops: {error}',
          { impId: request.impId, error: getErrorMessage(error) },
        );

        await removeCheckpointHistory(deps, { operationId: request.operationId, name });

        return discarded;
      })
      .exhaustive();
  }
}
