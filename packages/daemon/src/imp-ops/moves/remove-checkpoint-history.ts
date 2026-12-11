import type { ImpDatabase } from '../../platform/db/open-database';
import { buildOperationHolder } from '../../vm/storage/artifacts/build-operation-holder';
import { readArtifact } from '../../vm/storage/artifacts/read-artifact';
import { toStageKey } from '../../vm/storage/artifacts/to-stage-key';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { StorageBackend } from '../../vm/storage/storage-backend';

// Removes what a start's seal wrote of the history, all named for the operation: its staging, the
// operation's hold on the committed artifact, which retention then removes, or the files a commit
// renamed before a failure cut its row, which no retention sees.
export async function removeCheckpointHistory(
  deps: Readonly<{
    db: ImpDatabase;
    storage: Pick<StorageBackend, 'removeArtifact'>;
    artifacts: Pick<ArtifactService, 'releaseArtifact'>;
  }>,
  operationId: string,
): Promise<void> {
  const artifactId = `ch-${operationId}`;

  await deps.storage.removeArtifact(toStageKey(operationId));

  const committed = await readArtifact(deps.db, artifactId);

  if (committed === undefined) {
    await deps.storage.removeArtifact(artifactId);

    return;
  }

  await deps.artifacts.releaseArtifact(artifactId, {
    holder: buildOperationHolder(operationId),
  });
}
