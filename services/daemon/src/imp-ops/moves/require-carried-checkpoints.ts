import { listMoveCheckpoints } from '../../platform/db/checkpoint-record';
import type { ImpDatabase } from '../../platform/db/open-database';
import { buildCheckpointLimitError } from './build-checkpoint-limit-error';

// Refuses an imp with more checkpoints than a move carries, and returns their IDs oldest first.
export async function requireCarriedCheckpoints(
  db: ImpDatabase,
  impId: string,
  maxCheckpoints: number,
): Promise<string[]> {
  const listed = await listMoveCheckpoints(db, impId);

  if (listed.length > maxCheckpoints) {
    throw buildCheckpointLimitError(listed.length, maxCheckpoints);
  }

  return listed.toReversed().map((checkpoint) => checkpoint.id);
}
