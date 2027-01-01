import { listCheckpoints as listStored } from '../../features/checkpoints/checkpoint-record';
import type { CheckpointRecord } from '../../features/checkpoints/checkpoint-record';
import { buildCheckpointStore } from '../../impd/build-checkpoint-store';
import type { ImpQueries } from '../../platform/db/open-database';

// The checkpoints of an imp as impd reads them from the database, newest first
export function listCheckpoints(db: ImpQueries, impID: string): Promise<CheckpointRecord[]> {
  return listStored(buildCheckpointStore(db), impID);
}
