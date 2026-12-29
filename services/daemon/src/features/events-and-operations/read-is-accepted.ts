import type { ImpEvent } from '@impz/api';
import type { LoggedImpEvent } from '../../platform/db/imp-log-entry';
import type { EventLogReads } from './open-event-stream';

export async function readIsAccepted(
  reads: Pick<EventLogReads, 'accepts'>,
  event: Readonly<ImpEvent> | null,
  logged: Readonly<LoggedImpEvent>,
): Promise<boolean> {
  if (event === null) {
    return false;
  }

  const verdict = await reads.accepts?.(event, logged);

  return verdict ?? true;
}
