import type { EventPosition } from '../../core/events/events';
import { isRefused } from '../../core/tables/refused';
import { readLogEnd } from './read-log-end';
import type { ExportedEvent, ExportedLog } from './types';

const PAGE_EVENTS = 500;

interface FollowDeps {
  readonly events: ExportedLog;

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

  let position = deps.from;
  let stored = deps.from;
  let running: Promise<void> | null = null;
  let isAsked = false;

  const runPass = async (): Promise<void> => {
    while (!closing.signal.aborted) {
      const page = await deps.events.read(position, PAGE_EVENTS);

      if (isRefused(page)) {
        position = await readLogEnd(deps.events);
      } else {
        for (const event of page.events) {
          deps.record(event);
        }

        position = page.next;
      }

      if (position === stored) {
        return;
      }

      await deps.writePosition(position);

      stored = position;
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

    unfollow();

    await running;
  };
}
