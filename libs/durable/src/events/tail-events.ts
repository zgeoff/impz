import type { ChangeSignal } from '../operations/create-change-signal';

export interface EventLogReset {
  readonly kind: 'reset';
  readonly prunedThrough: number;
}

// a page of the log, with each row in the reader's own form
export type EventLogPage<Event> =
  | {
      readonly kind: 'events';
      readonly events: readonly Event[];

      // the cursor for the next read: past a row this read skipped too
      readonly throughSeq: number;
      readonly hasMore: boolean;
    }
  | EventLogReset;

interface TailEventsOptions<Event> {
  readonly changes: ChangeSignal;
  readonly readAfter: (after: number) => Promise<EventLogPage<Event>>;
  readonly after: number;
  readonly signal: AbortSignal;

  // when given, a failed read calls it and the tail reads again after the next commit; without
  // it, the failure ends the tail
  readonly onReadError?: (error: unknown) => void;
}

export async function* tailEvents<Event>(
  options: TailEventsOptions<Event>,
): AsyncGenerator<readonly Event[], EventLogReset | null> {
  // a tail of its own, so the wait it leaves behind on a return or a throw ends with it
  const stop = new AbortController();

  const stopTail = (): void => {
    stop.abort();
  };

  options.signal.addEventListener('abort', stopTail);

  try {
    let cursor = options.after;
    let changed: Promise<void> | null = null;

    while (!options.signal.aborted) {
      // taken before the read, so a commit during the read still wakes the wait; kept across
      // the reads of a backlog, so each pass adds no abort listener to the signal
      changed ??= options.changes.next(stop.signal);

      const read = await readOrReport(options, cursor);

      if (read === null) {
        await changed;

        changed = null;
        continue;
      }

      if (read.kind === 'reset') {
        return read;
      }

      if (read.events.length > 0) {
        yield read.events;
      }

      cursor = read.throughSeq;

      if (!read.hasMore) {
        await changed;

        changed = null;
      }
    }

    return null;
  } finally {
    options.signal.removeEventListener('abort', stopTail);
    stop.abort();
  }
}

async function readOrReport<Event>(
  options: TailEventsOptions<Event>,
  cursor: number,
): Promise<EventLogPage<Event> | null> {
  if (options.onReadError === undefined) {
    return options.readAfter(cursor);
  }

  try {
    return await options.readAfter(cursor);
  } catch (error) {
    options.onReadError(error);

    return null;
  }
}
