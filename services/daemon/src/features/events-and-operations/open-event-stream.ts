import type { EventCursor, ImpEvent } from '@impz/api';
import type { ChangeSignal } from '@impz/durable';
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

  readonly present: (event: LoggedImpEvent, logID: string) => Promise<ImpEvent | null>;

  readonly accepts?: (event: ImpEvent) => boolean | Promise<boolean>;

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
// event; a prune that passes its cursor sends a reset, which ends the stream.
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
    const opened = await options.readHead();

    const start = pickStreamStart(options.cursor, { head: opened, logID });

    if (start.kind === 'resume') {
      const pages = tailImpEvents({
        changes: options.changes,
        readAfter: (cursor) => options.readAfter(cursor, READ_LIMIT),
        after: start.after,
        signal: stop.signal,
      });

      const reset = yield* presentPages(pages, options, { logID, signal: stop.signal });

      if (reset === null) {
        return;
      }
    }

    const head = start.kind === 'reset' ? opened : await options.readHead();

    if (!stop.signal.aborted) {
      yield buildCursorEvent('Reset', { seq: head, logID, at: options.now() });
    }
  } finally {
    options.signal?.removeEventListener('abort', stopStream);
    cancelTimer?.();
    stop.abort();
  }
}

interface StreamPlace {
  readonly logID: string;
  readonly signal: AbortSignal;
}

async function* presentPages(
  pages: AsyncGenerator<readonly LoggedImpEvent[], ImpEventsReset | null>,
  reads: EventLogReads,
  place: StreamPlace,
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

      if (readSeq !== null && readSeq !== sentSeq) {
        yield buildCursorEvent('Position', { seq: readSeq, logID, at: reads.now() });
      }

      step = await pages.next();
    }

    return step.value;
  } finally {
    await pages.return(null);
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

interface Judged {
  readonly event: ImpEvent | null;
}

async function judgeEvent(
  reads: EventLogReads,
  logged: Readonly<LoggedImpEvent>,
  place: StreamPlace,
): Promise<Judged> {
  const event = await reads.present(logged, place.logID);

  // the filter may read, so a credential revoked while the event was presented starts none
  if (place.signal.aborted) {
    return { event: null };
  }

  const isAccepted = await readIsAccepted(reads, event);

  return { event: isAccepted ? event : null };
}
