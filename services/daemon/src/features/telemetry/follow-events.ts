import { toSettledResult } from '@zgeoff/std';
import type { EventPosition } from '../../core/events/events';
import { isRefused } from '../../core/tables/refused';
import { readLogEnd } from './read-log-end';
import type { ExportedEvent, ExportedLog } from './types';

// The library drops each span past the 2048 that wait to be sent. An event writes up to ten.
const PAGE_EVENTS = 200;

interface FollowDeps {
  readonly events: ExportedLog;

  // sends every span that waits
  readonly flushSpans: () => Promise<void>;

  // where the last export stopped, as stored
  readonly from: EventPosition;
  readonly writePosition: (position: EventPosition) => Promise<void>;
  readonly record: (event: ExportedEvent) => void;
  readonly logFailure: (error: unknown) => void;
}

// Reads the log to its end now, and again each time that it grows. The function it returns waits
// for the page in hand.
export function followEvents(deps: FollowDeps): () => Promise<void> {
  const closing = new AbortController();

  const closed = Promise.withResolvers<void>();
  let position = deps.from;
  let stored = deps.from;
  let unsentEvents = 0;
  let running: Promise<void> | null = null;
  let isAsked = false;

  const writeProgress = async (): Promise<void> => {
    if (position !== stored) {
      await deps.writePosition(position);

      stored = position;
    }
  };

  const sendSpans = async (): Promise<void> => {
    const sent = await toSettledResult(Promise.race([deps.flushSpans(), closed.promise]));

    if (sent.status === 'rejected') {
      deps.logFailure(sent.reason);
    }
  };

  const runPass = async (): Promise<void> => {
    // a position that failed to store goes first, so a kill repeats one page at most
    await writeProgress();

    while (!closing.signal.aborted) {
      const page = await deps.events.read(position, PAGE_EVENTS - unsentEvents);

      if (isRefused(page)) {
        position = await readLogEnd(deps.events);
      } else {
        for (const event of page.events) {
          deps.record(event);
        }

        position = page.next;
        unsentEvents += page.events.length;

        if (unsentEvents === PAGE_EVENTS) {
          await sendSpans();

          unsentEvents = 0;
        }
      }

      if (position === stored) {
        return;
      }

      await writeProgress();
    }
  };

  const runPasses = async (): Promise<void> => {
    while (isAsked) {
      isAsked = false;

      // the position in memory is past every event counted, so the next pass counts none twice
      try {
        await runPass();
      } catch (error) {
        deps.logFailure(error);
      }
    }

    running = null;
  };

  const ask = (): void => {
    isAsked = true;
    running ??= runPasses();
  };

  const unfollow = deps.events.follow(ask);

  ask();

  return async () => {
    closing.abort();
    closed.resolve();

    unfollow();

    await running;
  };
}
