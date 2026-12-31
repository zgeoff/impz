import type { Checkpoint } from '@impz/api';

interface CheckpointFacts {
  readonly id: string;
  readonly label: string | null;
  readonly createdAt: Date;
  readonly sizeBytes: number | null;
  readonly diskBytes: number;
}

export function toApiCheckpoint(checkpoint: CheckpointFacts): Checkpoint {
  return {
    id: checkpoint.id,
    createdAt: checkpoint.createdAt,
    diskMib: Math.ceil(checkpoint.diskBytes / 1_048_576),
    ...(checkpoint.label !== null && { label: checkpoint.label }),
    ...(checkpoint.sizeBytes !== null && { sizeBytes: checkpoint.sizeBytes }),
  };
}
