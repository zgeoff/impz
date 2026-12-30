import type { MoveFileHolder, MoveFileHolds } from '../../features/moves/move-file-holds';
import { ImpdError } from '../../platform/errors/impd-error';
import { buildOperationHolder } from '../../vm/storage/artifacts/build-operation-holder';

// Moves the checkpoint history from the start operation's hold to the set's, so it lives exactly as
// long as the set does.
export async function holdCheckpointHistory(
  files: Pick<MoveFileHolds, 'holdFiles'>,
  request: Readonly<{ artifactId: string; holder: MoveFileHolder; operationId: string }>,
): Promise<void> {
  const previous = buildOperationHolder(request.operationId);

  const held = await files.holdFiles(request.artifactId, request.holder, previous);

  if (held.kind === 'refused') {
    throw new ImpdError('CONFLICT', {
      message: `the checkpoints could not be held for the move: ${held.refusal.code}`,
    });
  }
}
