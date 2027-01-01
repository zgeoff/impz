import type { EventCursor, EventPage, ImpEvent } from '@impz/api';
import type { EventLogPage } from '@impz/durable';
import { match } from 'ts-pattern';
import { buildCursorEvent } from './build-cursor-event';
import { isCursorInLog } from './is-cursor-in-log';
import type { EventLogReads } from './open-event-stream';
import { readIsAccepted } from './read-is-accepted';
import type { LoggedEvent } from './types';

// A page for a cursor that this log no longer holds has a reset as its one event.
export async function readEventPage(
  reads: EventLogReads,
  cursor: Readonly<EventCursor>,
  limit: number,
): Promise<EventPage> {
  const logID = await reads.readLogID();
  const head = await reads.readHead();

  if (!isCursorInLog(cursor, { head, logID })) {
    return buildResetPage(head, logID, reads.now());
  }

  const read = await reads.readAfter(cursor.after, limit);

  return match(read)
    .returnType<EventPage | Promise<EventPage>>()
    .with({ kind: 'reset' }, () => buildResetPage(head, logID, reads.now()))
    .with({ kind: 'events' }, (found) => readAcceptedPage(reads, logID, found))
    .exhaustive();
}

function buildResetPage(head: number, logID: string, atMs: number): EventPage {
  return {
    events: [buildCursorEvent('Reset', { seq: head, logID, at: atMs })],
    after: head,
    logId: logID,
    hasMore: false,
  };
}

async function readAcceptedPage(
  reads: EventLogReads,
  logID: string,
  found: Extract<EventLogPage<LoggedEvent>, { kind: 'events' }>,
): Promise<EventPage> {
  const events: ImpEvent[] = [];

  for (const logged of found.events) {
    const event = await reads.present(logged, logID);
    const isAccepted = await readIsAccepted(reads, event);

    if (event !== null && isAccepted) {
      events.push(event);
    }
  }

  return { events, after: found.throughSeq, logId: logID, hasMore: found.hasMore };
}
