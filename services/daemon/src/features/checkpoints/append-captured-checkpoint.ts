import invariant from 'tiny-invariant';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { appendCheckpointEvent, readCheckpointById } from './checkpoint-record';

// Runs in the commit that publishes the files, so no kill leaves a checkpoint without its event.
export async function appendCapturedCheckpoint(
  trx: ImpTransaction,
  atMs: number,
  id: string,
): Promise<void> {
  const checkpoint = await readCheckpointById(trx, id);

  invariant(checkpoint, `Capture ${id} has no checkpoint to announce.`);

  await appendCheckpointEvent(trx, atMs, 'CheckpointAdded', checkpoint);
}
