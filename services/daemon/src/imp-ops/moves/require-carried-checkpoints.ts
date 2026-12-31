import { checkpointCopies } from '../../features/checkpoints/checkpoint-copies';
import type { ImpDatabase } from '../../platform/db/open-database';
import { buildCheckpointLimitError } from './build-checkpoint-limit-error';

// Refuses an imp with more checkpoints than a move carries, and returns their IDs oldest first.
export async function requireCarriedCheckpoints(
  db: ImpDatabase,
  impId: string,
  maxCheckpoints: number,
): Promise<string[]> {
  const checkpoints = await checkpointCopies.readCopied('same', db, impId);

  if (checkpoints.length > maxCheckpoints) {
    throw buildCheckpointLimitError(checkpoints.length, maxCheckpoints);
  }

  return checkpoints.map((checkpoint) => checkpoint.id);
}
