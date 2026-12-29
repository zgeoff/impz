import { EVENT_VERSION } from '@impz/api';
import type { EventCursor, Imp, ImpEvent } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import { P, match } from 'ts-pattern';
import type { Principal } from '../../platform/caller/types';
import type { ImpEventLog } from '../../platform/db/create-imp-event-log';
import type { LoggedImpEvent } from '../../platform/db/imp-log-entry';
import type { ImpRecord } from '../../platform/db/list-imps';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { mergeSignals } from '../../platform/process/merge-signals';
import { isHostManager } from '../../services/access/principal/is-host-manager';
import { isImpVisible } from '../../services/access/principal/is-imp-visible';
import { createEventCheck } from './create-event-check';
import { openEventStream } from './open-event-stream';
import type { EventLogReads } from './open-event-stream';
import { readApiEvent } from './read-api-event';
import { readEventPage } from './read-event-page';
import { readLoggedImps, toLoggedImp } from './read-logged-imps';
import type { LoggedImp } from './read-logged-imps';

const LIST_LIMIT = 100;

interface EventRouteDeps {
  readonly now: () => number;
  readonly imps: {
    readonly events: Pick<ImpEventLog, 'changes' | 'readHead' | 'readLogID' | 'readAfter'>;
    readonly listImpRecords: () => Promise<ImpRecord[]>;
    readonly toApi: (imp: ImpRecord) => Promise<Imp>;
  };
}

interface EventCaller {
  readonly principal: Readonly<Principal>;
  readonly nowMs: number;
  readonly ends: AbortSignal | null;
}

interface EventStreamCall {
  readonly context: EventCaller;
  readonly input: EventCursor | undefined;
  readonly signal?: AbortSignal | undefined;
}

interface EventListCall {
  readonly context: EventCaller;
  readonly input: EventCursor & { readonly limit?: number | undefined };
}

export function createEventRoutes(
  deps: EventRouteDeps,
  listCallerImps: (caller: Pick<EventCaller, 'principal' | 'nowMs'>) => Promise<Imp[]>,
  readEventViews: (listed: Imp[]) => Promise<Imp[]>,
) {
  const readEventView = async (imp: ImpRecord) => {
    const view = await deps.imps.toApi({ ...imp, sleepBootID: imp.sleepBootID ?? null });
    const [shown] = await readEventViews([view]);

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

    const state = { hasReadLog: false };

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

    const readIdentified = async (impId: string, beforeSeq: number): Promise<LoggedImp | null> => {
      await readLog(beforeSeq);

      const known = seen.get(impId);

      if (known !== undefined) {
        return known;
      }

      const records = await deps.imps.listImpRecords();

      const record = records.find((each) => each.id === impId);

      return record === undefined ? null : toLoggedImp(record);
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

        const listed = await listCallerImps({ principal, nowMs: readDecisionMs() });
        const imps = await readEventViews(listed);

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
    stream: (options: EventStreamCall) =>
      openEventStream({
        ...buildCallerReads(options.context.principal, deps.now),
        cursor: options.input ?? {},
        changes: deps.imps.events.changes,
        signal: mergeSignals(options.signal, options.context.ends),
        endsAt: options.context.principal.expiresAt,
      }),

    list: (options: EventListCall) =>
      readEventPage(
        buildCallerReads(options.context.principal, () => options.context.nowMs),
        options.input,
        options.input.limit ?? LIST_LIMIT,
      ),
  };
}
