import type { ImpDatabase } from '../../platform/db/open-database';
import { buildOperationHolder } from '../../vm/storage/artifacts/build-operation-holder';
import { readArtifact } from '../../vm/storage/artifacts/read-artifact';
import { toStageKey } from '../../vm/storage/artifacts/to-stage-key';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { StorageBackend } from '../../vm/storage/storage-backend';

// Removes what a start wrote of one history, all named for the operation and the history's name:
// its staging, the operation's hold on the committed artifact, which retention then removes, or the
// files a commit renamed before a failure cut its row, which no retention sees.
export async function removeCheckpointHistory(
  deps: Readonly<{
    db: ImpDatabase;
    storage: Pick<StorageBackend, 'removeArtifact'>;
    artifacts: Pick<ArtifactService, 'releaseArtifact'>;
  }>,
  history: Readonly<{ operationId: string; name: string }>,
): Promise<void> {
  const artifactId = `ch-${history.name}`;

  await deps.storage.removeArtifact(toStageKey(history.operationId));

  const committed = await readArtifact(deps.db, artifactId);

  if (committed === undefined) {
    await deps.storage.removeArtifact(artifactId);

    return;
  }

  await deps.artifacts.releaseArtifact(artifactId, {
    holder: buildOperationHolder(history.operationId),
  });
}
