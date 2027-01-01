import type { EventCursor, ImpEvent } from '@impz/api';
import { P, match } from 'ts-pattern';

// Null after a reset, which leaves the reader no place in the log. A kind from a newer impd, whose
// seq may be of another sort, keeps the cursor.
export function pickNextCursor(
  cursor: Readonly<EventCursor>,
  event: Readonly<ImpEvent>,
): EventCursor | null {
  return match(event)
    .with({ ev: 'Reset' }, () => null)
    .with(
      {
        ev: P.union(
          'ImpAdded',
          'ImpChanged',
          'ImpRemoved',
          'CheckpointAdded',
          'CheckpointRemoved',
          'GovernorDecision',
          'AgentExec',
          'MoveStarted',
          'MoveAborted',
          'broker.setup-failed',
          'Position',
        ),
      },
      (logged) => ({ after: logged.seq, logID: logged.logID }),
    )
    .otherwise(() => cursor);
}
