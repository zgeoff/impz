import { buildOperationHolder } from '../../vm/storage/artifacts/build-operation-holder';
import { toStageKey } from '../../vm/storage/artifacts/to-stage-key';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { StorageBackend } from '../../vm/storage/storage-backend';

// Removes what a start's seal wrote of the checkpoint history: its staging, and the operation's
// hold on the committed artifact, which the retention then removes. Both are named for the
// operation, so this finds them whether or not the seal recorded its result.
export async function removeCheckpointHistory(
  deps: Readonly<{
    storage: Pick<StorageBackend, 'removeArtifact'>;
    artifacts: Pick<ArtifactService, 'releaseArtifact'>;
  }>,
  operationId: string,
): Promise<void> {
  await deps.storage.removeArtifact(toStageKey(operationId));

  await deps.artifacts.releaseArtifact(`ch-${operationId}`, {
    holder: buildOperationHolder(operationId),
  });
}
