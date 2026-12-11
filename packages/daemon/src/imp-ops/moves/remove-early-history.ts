import { getErrorMessage } from '@impz/shared';
import type { ImpDatabase } from '../../platform/db/open-database';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { readArtifact } from '../../vm/storage/artifacts/read-artifact';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { removeCheckpointHistory } from './remove-checkpoint-history';

interface EarlyHistoryRemovalDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'removeArtifact'>;
  readonly artifacts: Pick<ArtifactService, 'releaseArtifact'>;
  readonly readRetention: () => () => Promise<void>;
}

// Removes the history that a start wrote before the imp stopped, its row and its files as well as
// its hold, since a history written again under the same operation takes the same artifact ID.
export async function removeEarlyHistory(
  deps: Readonly<EarlyHistoryRemovalDeps>,
  operationId: string,
): Promise<void> {
  const artifactId = `ch-${operationId}`;

  await removeCheckpointHistory(deps, operationId);

  const committed = await readArtifact(deps.db, artifactId);

  if (committed === undefined) {
    return;
  }

  // a pass fails on any artifact whose files it could not remove, which may be another's
  try {
    await deps.readRetention()();
  } catch (error) {
    getImpdLogger('move').warning('retention could not remove the files of an artifact: {error}', {
      error: getErrorMessage(error),
    });
  }

  const left = await readArtifact(deps.db, artifactId);

  if (left !== undefined) {
    throw new ImpdError('CONFLICT', {
      message:
        'the checkpoints changed while the move started, and the history written before the imp stopped could not be removed: start the move again',
    });
  }
}
