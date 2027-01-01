import type { Changed, Checkpoint } from '@impz/api';
import type { CallOptions } from '../types';
import { waitForChangeEnd } from './wait-for-change-end';
import type { ChangeWaitOptions } from './wait-for-change-end';

interface ImpReference {
  readonly name: string;
}

type CheckpointClient = Parameters<typeof waitForChangeEnd>[0] & {
  readonly checkpoints: {
    readonly list: (input: ImpReference, options?: CallOptions) => Promise<Checkpoint[]>;
  };
};

// Waits for the end of a checkpoint that impd answered, and returns it. Throws as
// `waitForChangeEnd` does when impd could not make it.
export async function waitForCheckpoint(
  client: CheckpointClient,
  changed: Changed<Checkpoint>,
  options: ChangeWaitOptions = {},
): Promise<Checkpoint> {
  if (changed.result !== null) {
    return changed.result;
  }

  const ended = await waitForChangeEnd(client, changed, options);

  if (ended === null || ended.impId === null) {
    throw new Error('impd gave neither the checkpoint that it made nor its imp');
  }

  const callOptions = options.signal === undefined ? {} : { signal: options.signal };

  const checkpoints = await client.checkpoints.list({ name: ended.impId }, callOptions);

  // An imp makes one checkpoint at a time, so the newest one from while the work ran is its own. The
  // list starts with the newest.
  const made = checkpoints.find(
    (checkpoint) =>
      checkpoint.createdAt >= ended.createdAt &&
      (ended.endedAt === null || checkpoint.createdAt <= ended.endedAt),
  );

  if (made === undefined) {
    throw new Error('the checkpoint was made, but is gone again');
  }

  return made;
}
