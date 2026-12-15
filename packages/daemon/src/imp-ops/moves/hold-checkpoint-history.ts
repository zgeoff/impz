import { ImpdError } from '../../platform/errors/impd-error';
import { buildOperationHolder } from '../../vm/storage/artifacts/build-operation-holder';
import type { ArtifactService } from '../../vm/storage/artifacts/types';

// Moves the checkpoint history from the start operation's hold to the set's, so it lives exactly as
// long as the set does.
export async function holdCheckpointHistory(
  artifacts: Pick<ArtifactService, 'holdArtifact' | 'releaseArtifact'>,
  request: Readonly<{ artifactId: string; holder: `set:${string}`; operationId: string }>,
): Promise<void> {
  const held = await artifacts.holdArtifact(request.artifactId, { holder: request.holder });

  if (held.kind === 'refused') {
    throw new ImpdError('CONFLICT', {
      message: `the checkpoints could not be held for the move: ${held.refusal.code}`,
    });
  }

  await artifacts.releaseArtifact(request.artifactId, {
    holder: buildOperationHolder(request.operationId),
  });
}
