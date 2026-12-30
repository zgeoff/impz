import { EVENT_VERSION } from '@impz/api';
import type { Imp, ImpEvent } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import { P, match } from 'ts-pattern';
import type { Handlers } from '../../api/types';
import type { Principal } from '../../platform/caller/types';
import type { ImpEventLog } from '../../platform/db/create-imp-event-log';
import type { LoggedImpEvent } from '../../platform/db/imp-log-entry';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { LiveCredential } from '../../platform/db/types';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { isHostManager } from '../../services/access/principal/is-host-manager';
import { isImpVisible } from '../../services/access/principal/is-imp-visible';
import { buildNextChanges } from './build-next-changes';
import { createEventCheck } from './create-event-check';
import { openEventStream } from './open-event-stream';
import type { EventLogReads } from './open-event-stream';
import { pickImpAtEvent } from './pick-imp-at-event';
import { readApiEvent } from './read-api-event';
import { readEventPage } from './read-event-page';
import { readLoggedImps, toLoggedImp } from './read-logged-imps';
import type { LoggedImp } from './read-logged-imps';

const LIST_LIMIT = 100;

export interface EventRouteDeps {
  readonly now: () => number;
  readonly imps: {
    readonly events: Pick<ImpEventLog, 'changes' | 'readHead' | 'readLogID' | 'readAfter'>;
    readonly listImpRecords: () => Promise<ImpRecord[]>;
    readonly toApi: (imp: ImpRecord) => Promise<Imp>;
  };
  readonly listCallerImps: (caller: LiveCredential) => Promise<Imp[]>;

  // the views an event shows, with the fields that other parts add
  readonly readEventViews: (listed: Imp[]) => Promise<Imp[]>;
}

export function createEventRoutes(
  deps: EventRouteDeps,
): Handlers<'events-and-operations'>['events'] {
  const readEventView = async (imp: ImpRecord) => {
    const view = await deps.imps.toApi({ ...imp, sleepVMID: imp.sleepVMID ?? null });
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
  ): EventLogReads => {
    // The live imps this reader has seen in the log, by ID. A removed imp leaves, so its later
    // events are no imp's, as they are for a reader that starts after its removal.
    const seen = new Map<string, LoggedImp>();

    const state = {
      hasReadLog: false,
      changes: buildNextChanges(deps.imps.events.readAfter),
    };

    // A reader that starts mid-log has seen no change of an imp the events name, so the first
    // event that names one reads the changes before it.
    const readLog = async (beforeSeq: number): Promise<void> => {
      if (state.hasReadLog) {
        return;
      }

      state.hasReadLog = true;

      const logged = await readLoggedImps({ readAfter: deps.imps.events.readAfter, beforeSeq });

      for (const [id, attributes] of logged) {
        if (!seen.has(id)) {
          seen.set(id, attributes);
        }
      }
    };

    const readIdentified = async (impId: string, eventSeq: number): Promise<LoggedImp | null> => {
      await readLog(eventSeq);

      const known = seen.get(impId);

      if (known !== undefined) {
        return known;
      }

      // read before the log, so a change that lands between the two reads is in the log's answer
      const records = await deps.imps.listImpRecords();

      const record = records.find((each) => each.id === impId);

      if (record === undefined) {
        return null;
      }

      const next = await state.changes.readNext(impId, eventSeq);

      return pickImpAtEvent(record, next);
    };

    const readIsCallerEvent = async (logged: Readonly<LoggedImpEvent>): Promise<boolean> => {
      const imp = await match(logged)
        .with({ ev: P.union('ImpAdded', 'ImpChanged') }, (changed) => {
          seen.set(changed.imp.id, toLoggedImp(changed.imp));

          const previous = changed.ev === 'ImpChanged' ? changed.claimVisibility?.before : null;

          return Promise.resolve(toLoggedImp(previous ?? changed.imp));
        })
        .with({ ev: 'ImpRemoved' }, (removed) => {
          seen.delete(removed.imp.id);

          return Promise.resolve(toLoggedImp(removed.imp));
        })
        .with({ ev: P.union('CheckpointAdded', 'CheckpointRemoved') }, (checkpoint) =>
          readIdentified(checkpoint.checkpoint.impId, checkpoint.seq),
        )
        .with({ ev: P.union('GovernorDecision', 'AgentExec') }, (named) =>
          named.impId === null ? Promise.resolve(null) : readIdentified(named.impId, named.seq),
        )
        .exhaustive();

      const now = readDecisionMs();

      // An event of no imp, such as a removed imp's, or a row logged before impd stored the imp's
      // ID with each event, shows only to a reader of the whole host.
      return imp === null
        ? isHostManager(principal, now)
        : !imp.isHidden && isImpVisible(principal, imp.attributes, 'read', now);
    };

    return {
      readHead: deps.imps.events.readHead,
      readLogID: deps.imps.events.readLogID,
      readAfter: deps.imps.events.readAfter,
      readSnapshot: async (head, logID) => {
        // a snapshot starts the reader's view over: the log a reset skipped may hold a removal
        // this reader never saw
        seen.clear();

        state.hasReadLog = false;
        state.changes = buildNextChanges(deps.imps.events.readAfter);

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
      present: async (event, logID) => {
        try {
          return await readApiEvent(event, readEventView, logID);
        } catch (error) {
          getImpdLogger('events').warning('left out event {seq}: {error}', {
            seq: event.seq,
            error: getErrorMessage(error),
          });

          return null;
        }
      },

      // the log is read in order, so an imp's change is seen before the events that follow it
      accepts: (event, logged) => isEventValid(event) && readIsCallerEvent(logged),
      now: deps.now,
    };
  };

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
