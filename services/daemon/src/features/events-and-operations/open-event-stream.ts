import type { EventCursor, ImpEvent } from '@impz/api';
import type { ChangeSignal } from '@impz/durable';
import { match } from 'ts-pattern';
import type { LoggedImpEvent } from '../../platform/db/imp-log-entry';
import type { ImpEventsAfter } from '../../platform/db/read-imp-events-after';
import { tailImpEvents } from '../../platform/db/tail-imp-events';
import type { ImpEventsReset } from '../../platform/db/tail-imp-events';
import type { StartTimer } from '../../platform/process/start-timer';
import { startTimerAt } from '../../platform/process/start-timer-at';
import { buildCursorEvent } from './build-cursor-event';
import { pickStreamStart } from './pick-stream-start';
import { readIsAccepted } from './read-is-accepted';

export interface EventLogReads {
  readonly readHead: () => Promise<number>;
  readonly readLogID: () => Promise<string>;
  readonly readAfter: (after: number, limit: number) => Promise<ImpEventsAfter>;

  readonly readSnapshot: (head: number, logID: string) => Promise<readonly ImpEvent[]>;
  readonly present: (event: LoggedImpEvent, logID: string) => Promise<ImpEvent | null>;

  // the logged event is what the presented one came from, with the imp's record as logged
  readonly accepts?: (event: ImpEvent, logged: LoggedImpEvent) => boolean | Promise<boolean>;

  readonly now: () => number;
}

interface EventStreamOptions extends EventLogReads {
  readonly cursor: Readonly<EventCursor>;
  readonly changes: ChangeSignal;
  readonly signal?: AbortSignal | undefined;

  readonly endsAt: number | null;

  readonly startTimer?: StartTimer;
}

const READ_LIMIT = 500;

// The stream reads the log at its own pace, so a slow reader falls behind and never loses an
// event; a prune that passes its cursor sends a reset and a new snapshot.
export async function* openEventStream(options: EventStreamOptions): AsyncGenerator<ImpEvent> {
  const stop = new AbortController();

  const stopStream = (): void => {
    stop.abort();
  };

  options.signal?.addEventListener('abort', stopStream);

  // a listener added to a signal that already aborted never runs
  if (options.signal?.aborted === true) {
    stopStream();
  }

  const cancelTimer =
    options.endsAt === null
      ? null
      : startTimerAt(stopStream, options.endsAt, {
          now: options.now,
          ...(options.startTimer !== undefined && { startTimer: options.startTimer }),
        });

  try {
    const logID = await options.readLogID();
    const head = await options.readHead();

    const start = pickStreamStart(options.cursor, { head, logID });

    const opening = match(start)
      .with({ kind: 'snapshot' }, () => ({ isReset: false, hasSnapshot: true, after: head }))
      .with({ kind: 'reset' }, () => ({ isReset: true, hasSnapshot: true, after: head }))
      .with({ kind: 'resume' }, (resume) => ({
        isReset: false,
        hasSnapshot: false,
        after: resume.after,
      }))
      .exhaustive();

    if (opening.isReset && !stop.signal.aborted) {
      yield buildCursorEvent('Reset', { seq: head, logID, at: options.now() });
    }

    // a reader that opened with no cursor may be a client that knows no Reset or Position, and
    // an unknown event kind fails its stream
    const knowsCursorEvents = options.cursor.after !== undefined;

    if (opening.hasSnapshot) {
      yield* readSnapshotAt(options, { head, logID, knowsCursorEvents, signal: stop.signal });
    }

    let after = opening.after;

    while (!stop.signal.aborted) {
      const pages = tailImpEvents({
        changes: options.changes,
        readAfter: (cursor) => options.readAfter(cursor, READ_LIMIT),
        after,
        signal: stop.signal,
      });

      const reset = yield* presentPages(pages, options, {
        logID,
        knowsCursorEvents,
        signal: stop.signal,
      });

      // a reader with no cursor gets no Reset, so its stream ends here, and its reconnect takes
      // the snapshot
      if (reset === null || !knowsCursorEvents) {
        return;
      }

      after = await options.readHead();

      if (stop.signal.aborted) {
        return;
      }

      yield buildCursorEvent('Reset', { seq: after, logID, at: options.now() });

      yield* readSnapshotAt(options, {
        head: after,
        logID,
        knowsCursorEvents,
        signal: stop.signal,
      });
    }
  } finally {
    options.signal?.removeEventListener('abort', stopStream);
    cancelTimer?.();
    stop.abort();
  }
}

interface StreamPlace {
  readonly logID: string;
  readonly knowsCursorEvents: boolean;
}

// The snapshot ends with the head it was read at, so a reader that sees no imp still has a cursor.
// A credential revoked meanwhile gets no more of it.
async function* readSnapshotAt(
  reads: EventLogReads,
  place: Readonly<StreamPlace & { head: number; signal: AbortSignal }>,
): AsyncGenerator<ImpEvent> {
  const signal = place.signal;

  const snapshot = await raceAbort(() => reads.readSnapshot(place.head, place.logID), signal);

  if (snapshot === null) {
    return;
  }

  for (const event of snapshot) {
    if (signal.aborted) {
      return;
    }

    yield event;
  }

  if (signal.aborted) {
    return;
  }

  if (place.knowsCursorEvents) {
    yield buildCursorEvent('Position', { seq: place.head, logID: place.logID, at: reads.now() });
  }
}

// The work's result, or null when the signal aborts first. The work never starts after an abort,
// and one that an abort cuts off runs on unobserved.
async function raceAbort<T>(start: () => Promise<T>, signal: AbortSignal): Promise<T | null> {
  if (signal.aborted) {
    return null;
  }

  const aborted = Promise.withResolvers<null>();

  const onAbort = (): void => {
    aborted.resolve(null);
  };

  signal.addEventListener('abort', onAbort, { once: true });

  const work = start();

  try {
    return await Promise.race([work, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function* presentPages(
  pages: AsyncGenerator<readonly LoggedImpEvent[], ImpEventsReset | null>,
  reads: EventLogReads,
  place: Readonly<StreamPlace & { signal: AbortSignal }>,
): AsyncGenerator<ImpEvent, ImpEventsReset | null> {
  const logID = place.logID;
  const signal = place.signal;

  try {
    let step = await pages.next();

    while (step.done !== true) {
      let sentSeq: number | null = null;

      for (const logged of step.value) {
        // a credential revoked meanwhile gets no event, and its stream ends without waiting for
        // the reader's filter, which may wait on a read
        const judged = await raceAbort(() => judgeEvent(reads, logged, { logID, signal }), signal);

        // an abort can land in the hops between the verdict and this line, after the race settled
        if (judged === null || signal.aborted) {
          return null;
        }

        if (judged.event !== null) {
          sentSeq = logged.seq;
          yield judged.event;
        }
      }

      if (signal.aborted) {
        return null;
      }

      const readSeq = step.value.at(-1)?.seq ?? null;

      if (place.knowsCursorEvents && readSeq !== null && readSeq !== sentSeq) {
        yield buildCursorEvent('Position', { seq: readSeq, logID, at: reads.now() });
      }

      step = await pages.next();
    }

    return step.value;
  } finally {
    await pages.return(null);
  }
}

interface Judged {
  readonly event: ImpEvent | null;
}

async function judgeEvent(
  reads: EventLogReads,
  logged: Readonly<LoggedImpEvent>,
  place: Readonly<{ logID: string; signal: AbortSignal }>,
): Promise<Judged> {
  const event = await reads.present(logged, place.logID);

  // the filter may read, so a credential revoked while the event was presented starts none
  if (place.signal.aborted) {
    return { event: null };
  }

  const isAccepted = await readIsAccepted(reads, event, logged);

  return { event: isAccepted ? event : null };
}
