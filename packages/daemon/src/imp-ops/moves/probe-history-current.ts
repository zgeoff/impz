import { listCheckpoints } from '../../platform/db/checkpoint-record';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { EarlyHistory } from './early-history-schema';
import { isSameCheckpointList } from './is-same-checkpoint-list';

// whether the imp's checkpoints are, in order, those that the early history was written from
export async function probeHistoryCurrent(
  db: ImpDatabase,
  impId: string,
  early: Readonly<EarlyHistory> | undefined,
): Promise<boolean> {
  if (early === undefined) {
    return false;
  }

  const listed = await listCheckpoints(db, impId);

  const currentIds = listed.toReversed().map((checkpoint) => checkpoint.id);

  return isSameCheckpointList(early.checkpointIds, currentIds);
}
