import type { Checkpoint } from '../schemas/checkpoint-schema';
import type { Operation } from '../schemas/operation-schema';

type WorkTimes = Pick<Operation, 'createdAt' | 'endedAt'>;

// The checkpoint that an operation made, from its imp's list, which starts with the newest. An imp
// makes one checkpoint at a time, so the newest one from while the work ran is its own. Undefined
// once that checkpoint is removed.
export function pickMadeCheckpoint(
  checkpoints: readonly Checkpoint[],
  work: WorkTimes,
): Checkpoint | undefined {
  return checkpoints.find(
    (checkpoint) =>
      checkpoint.createdAt >= work.createdAt &&
      (work.endedAt === null || checkpoint.createdAt <= work.endedAt),
  );
}
