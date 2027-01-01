import type { ImpQueries } from '../../platform/db/open-database';
import { readImpById } from '../rows/list-imps';
import { appendImpEvent } from './append-imp-event';
import type { LoggedCheckpoint } from './imp-log-entry';

type EventAboutImp =
  | {
      readonly ev: 'CheckpointAdded' | 'CheckpointRemoved';
      readonly checkpoint: Readonly<LoggedCheckpoint>;
    }
  | { readonly ev: 'MoveStarted' | 'MoveAborted'; readonly impId: string };

// Logs what a part of impd did with an imp, beside the imp as its row is now. Returns false, and
// logs nothing, for an imp that has no row any more.
export async function appendEventAboutImp(
  db: ImpQueries,
  impID: string,
  event: EventAboutImp,
  atMs: number,
): Promise<boolean> {
  const imp = await readImpById(db, impID);

  if (imp === undefined) {
    return false;
  }

  await appendImpEvent(db, { ...event, name: imp.name, imp }, atMs);

  return true;
}
