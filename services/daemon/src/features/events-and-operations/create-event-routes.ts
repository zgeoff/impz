import { getErrorMessage } from '@impz/shared';
import type { Handlers, PartCaller } from '../../api/types';
import { isRefused } from '../../core/tables/refused';
import { createEventCheck } from './create-event-check';
import { openEventStream } from './open-event-stream';
import type { EventLogReads } from './open-event-stream';
import { pickSeenEvent } from './pick-seen-event';
import { readApiEvent } from './read-api-event';
import { readEventPage } from './read-event-page';
import type { EventRouteDeps } from './types';

const LIST_LIMIT = 100;

export function createEventRoutes(
  deps: EventRouteDeps,
): Handlers<'events-and-operations'>['events'] {
  const isEventValid = createEventCheck(deps);

  // A page decides at its call's instant. A stream outlives that instant, so it decides at each
  // event's read, and ends at its caller's expiry.
  const buildCallerReads = (caller: PartCaller, readDecisionMs: () => number): EventLogReads => ({
    readHead: deps.events.readHead,
    readLogID: deps.events.readLogID,
    readAfter: deps.events.readAfter,
    present: async (logged, logID) => {
      const nowMs = readDecisionMs();

      const seen = pickSeenEvent(logged, {
        isImpSeen: (imp) => caller.access.canSee(imp, nowMs),
        isHostManager: () => caller.access.isHostManager(nowMs),
      });

      if (seen === null) {
        return null;
      }

      try {
        return await readApiEvent(seen, logID);
      } catch (error) {
        deps.log.warn('left out event {seq}: {error}', {
          seq: logged.seq,
          error: getErrorMessage(error),
        });

        return null;
      }
    },
    accepts: isEventValid,
    now: deps.now,
  });

  return {
    snapshot: async (_input, call) => {
      const live = await call.readCaller();

      // the position comes first, so the log after it holds each change made while the imps are read
      const position = {
        after: await deps.events.readHead(),
        logID: await deps.events.readLogID(),
      };

      const imps = await deps.listImps(live);

      return isRefused(imps) ? imps : { imps, position };
    },

    stream: (input, call) =>
      Promise.resolve(
        openEventStream({
          ...buildCallerReads(call.caller, deps.now),
          cursor: input,
          changes: deps.events.changes,
          signal: call.signal,
          endsAt: call.caller.principal.expiresAt,
          startTimerAt: deps.startTimerAt,
        }),
      ),

    list: async (input, call) => {
      const live = await call.readCaller();

      return readEventPage(
        buildCallerReads(live.caller, () => live.nowMs),
        input,
        input.limit ?? LIST_LIMIT,
      );
    },
  };
}
