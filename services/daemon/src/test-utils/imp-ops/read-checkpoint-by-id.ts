import { readCheckpointById as readStored } from '../../features/checkpoints/checkpoint-record';
import type { CheckpointRecord } from '../../features/checkpoints/checkpoint-record';
import { buildCheckpointStore } from '../../impd/build-checkpoint-store';
import type { ImpQueries } from '../../platform/db/open-database';

// A checkpoint as impd reads it from the database
export function readCheckpointById(
  db: ImpQueries,
  id: string,
): Promise<CheckpointRecord | undefined> {
  return readStored(buildCheckpointStore(db), id);
}
