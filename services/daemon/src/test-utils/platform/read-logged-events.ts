import invariant from 'tiny-invariant';
import type { LoggedImpEvent } from '../../core/events/imp-log-entry';
import type { LoggedDatabase } from '../../core/events/open-imp-database';

// every event the log holds after the seq, read as impd's own followers read it
export async function readLoggedEvents(
  db: LoggedDatabase,
  after: number,
): Promise<readonly LoggedImpEvent[]> {
  const read = await db.log.readAfter(after, 10_000);

  invariant(read.kind === 'events', `the log was pruned through ${String(after)}`);

  return read.events;
}
