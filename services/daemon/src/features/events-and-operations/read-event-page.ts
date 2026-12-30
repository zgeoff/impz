import type { EventCursor, EventPage, ImpEvent } from '@impz/api';
import { match } from 'ts-pattern';
import { buildCursorEvent } from './build-cursor-event';
import type { EventLogReads } from './open-event-stream';
import { pickStreamStart } from './pick-stream-start';
import { readIsAccepted } from './read-is-accepted';

// A page for a cursor that this log no longer holds has a reset as its one event.
export async function readEventPage(
  reads: EventLogReads,
  cursor: Readonly<EventCursor>,
  limit: number,
): Promise<EventPage> {
  const logID = await reads.readLogID();
  const head = await reads.readHead();

  return match(pickStreamStart(cursor, { head, logID }))
    .returnType<EventPage | Promise<EventPage>>()
    .with({ kind: 'reset' }, () => buildResetPage(reads, { head, logID }))
    .with({ kind: 'resume' }, (resume) =>
      readResumedPage(reads, { head, logID }, resume.after, limit),
    )
    .exhaustive();
}

interface PagePlace {
  readonly head: number;
  readonly logID: string;
}

function buildResetPage(reads: Pick<EventLogReads, 'now'>, place: PagePlace): EventPage {
  return {
    events: [buildCursorEvent('Reset', { seq: place.head, logID: place.logID, at: reads.now() })],
    after: place.head,
    logId: place.logID,
    hasMore: false,
  };
}

async function readResumedPage(
  reads: EventLogReads,
  place: PagePlace,
  after: number,
  limit: number,
): Promise<EventPage> {
  const read = await reads.readAfter(after, limit);

  if (read.kind === 'reset') {
    return buildResetPage(reads, place);
  }

  const events: ImpEvent[] = [];

  for (const logged of read.events) {
    const event = await reads.present(logged, place.logID);
    const isAccepted = await readIsAccepted(reads, event);

    if (event !== null && isAccepted) {
      events.push(event);
    }
  }

  return { events, after: read.throughSeq, logId: place.logID, hasMore: read.hasMore };
}
