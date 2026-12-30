import { EVENT_VERSION } from '@impz/api';
import type { ImpEvent } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import type { Handlers } from '../../api/types';
import type { Principal } from '../../platform/caller/types';
import type { ImpRecord } from '../../platform/db/list-imps';
import { toImpAttributes } from '../../platform/db/to-imp-attributes';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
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
  const readPlain = (imp: ImpRecord) =>
    deps.imps.toApi({ ...imp, sleepVMID: imp.sleepVMID ?? null });

  const readFull = async (imp: ImpRecord) => {
    const view = await readPlain(imp);
    const [shown] = await deps.readEventViews([view]);

    invariant(shown);

    return shown;
  };

  const isEventValid = createEventCheck({ now: deps.now });

  // A page decides at its call's instant. A stream outlives that instant, so it decides at each
  // event's read, and ends at its caller's expiry.
  const buildCallerReads = (
    principal: Readonly<Principal>,
    readDecisionMs: () => number,
  ): EventLogReads => ({
    readHead: deps.imps.events.readHead,
    readLogID: deps.imps.events.readLogID,
    readAfter: deps.imps.events.readAfter,
    readSnapshot: async (head, logID) => {
      const listed = await deps.listCallerImps({ principal, nowMs: readDecisionMs() });
      const imps = await deps.readEventViews(listed);

      const at = new Date(deps.now());

      return imps
        .map((imp): ImpEvent => ({
          // oxlint-disable-next-line id-length -- `v` is the event format's version field
          v: EVENT_VERSION,
          at,
          seq: head,
          logId: logID,
          ev: 'ImpAdded',
          reason: 'snapshot',
          imp,
        }))
        .filter((event) => isEventValid(event));
    },
    present: async (logged, logID) => {
      const now = readDecisionMs();

      const seen = pickSeenEvent(logged, {
        // a list and a snapshot show an image builder in spite of its hidden claim
        isImpSeen: (imp) =>
          (imp.claim?.isHidden !== true || imp.kind === 'builder') &&
          deps.access.isImpVisible(principal, toImpAttributes(imp), 'read', now),
        isHostManager: () => deps.access.isHostManager(principal, now),
      });

      if (seen === null) {
        return null;
      }

      try {
        return await readApiEvent(seen, { readFull, readPlain }, logID);
      } catch (error) {
        getImpdLogger('events').warning('left out event {seq}: {error}', {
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
    stream: (input, call) => {
      const principal = call.caller.principal;

      return Promise.resolve(
        openEventStream({
          ...buildCallerReads(principal, deps.now),
          cursor: input ?? {},
          changes: deps.imps.events.changes,
          signal: call.signal,
          endsAt: principal.expiresAt,
        }),
      );
    },

    list: async (input, call) => {
      const live = await call.readCaller();

      return readEventPage(
        buildCallerReads(live.caller.principal, () => live.nowMs),
        input,
        input.limit ?? LIST_LIMIT,
      );
    },
  };
}
