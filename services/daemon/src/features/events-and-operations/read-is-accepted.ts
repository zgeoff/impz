import type { ImpEvent } from '@impz/api';
import type { EventLogReads } from './open-event-stream';

export async function readIsAccepted(
  reads: Pick<EventLogReads, 'accepts'>,
  event: Readonly<ImpEvent> | null,
): Promise<boolean> {
  if (event === null) {
    return false;
  }

  const verdict = await reads.accepts?.(event);

  return verdict ?? true;
}
