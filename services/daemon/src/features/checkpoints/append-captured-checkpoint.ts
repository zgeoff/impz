import invariant from 'tiny-invariant';
import { readCheckpointById } from './checkpoint-record';
import type { CheckpointStore } from './types';

// Runs in the commit that publishes the files, so no kill leaves a checkpoint without its event.
export async function appendCapturedCheckpoint(
  store: Pick<CheckpointStore, 'listHeld' | 'appendEvent'>,
  atMs: number,
  id: string,
): Promise<void> {
  const checkpoint = await readCheckpointById(store, id);

  invariant(checkpoint, `Capture ${id} has no checkpoint to announce.`);

  await store.appendEvent(atMs, 'CheckpointAdded', checkpoint);
}
