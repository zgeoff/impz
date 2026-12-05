import { EVENT_VERSION } from '@impz/api';
import type { ImpAttributes, ImpEvent } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { P, match } from 'ts-pattern';
import type { LoggedImpEvent } from '../platform/db/imp-log-entry';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { createEventCheck } from '../platform/events/create-event-check';
import { openEventStream } from '../platform/events/open-event-stream';
import type { EventLogReads } from '../platform/events/open-event-stream';
import { readEventPage } from '../platform/events/read-event-page';
import { isHostManager } from '../platform/principal/is-host-manager';
import { isImpVisible } from '../platform/principal/is-imp-visible';
import type { Principal } from '../platform/principal/types';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { mergeSignals } from '../platform/process/merge-signals';
import type { CallerImps } from './build-caller-imps';
import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';
import { readApiEvent } from './read-api-event';
import { readIsAddedAfter, readLoggedImps } from './read-logged-imps';

const LIST_LIMIT = 100;

export function createEventRoutes(os: RpcImplementer, deps: RouterDeps, views: CallerImps) {
  const isEventValid = createEventCheck({ now: deps.now });

  // A page decides at its call's instant. A stream outlives that instant, so it decides at each
  // event's read, and ends at its caller's expiry.
  const buildCallerReads = (
    principal: Readonly<Principal>,
    readDecisionMs: () => number,
  ): EventLogReads => {
    // The live imps this reader has seen in the log, by ID. A removed imp leaves, so the map holds
    // only the host's imps, and a removed imp never shadows a later one of its name.
    const seen = new Map<string, ImpAttributes>();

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

    // An event that names only an imp's name may mean any live imp of that name, so every one
    // counts. An imp the log never held, or one created after the event, is no imp's, which
    // only a reader of the whole host may see.
    const readNamed = async (
      named: Readonly<{ name: string; seq: number; at: Date }>,
    ): Promise<ImpAttributes[]> => {
      await readLog(named.seq);

      const known = [...seen.values()].filter((imp) => imp.name === named.name);

      if (known.length > 0) {
        return known;
      }

      const record = await deps.imps.readImpRecord(named.name);

      if (record === undefined || record.createdAt.getTime() > named.at.getTime()) {
        return [];
      }

      // the wall clock orders an imp created before the event's millisecond, so no forward scan. A
      // clock that stepped backward breaks this: the event may then show to a limited reader.
      if (record.createdAt.getTime() < named.at.getTime()) {
        return [toImpAttributes(record)];
      }

      // the clock cannot order an imp created in the event's own millisecond, so the log does
      const isLater = await readIsAddedAfter({
        readAfter: deps.imps.events.readAfter,
        impId: record.id,
        afterSeq: named.seq,
      });

      return isLater ? [] : [toImpAttributes(record)];
    };

    const readIdentified = async (impId: string, beforeSeq: number): Promise<ImpAttributes[]> => {
      await readLog(beforeSeq);

      const known = seen.get(impId);

      if (known !== undefined) {
        return [known];
      }

      const records = await deps.imps.listImpRecords();

      const record = records.find((each) => each.id === impId);

      return record === undefined ? [] : [toImpAttributes(record)];
    };

    const readIsCallerEvent = async (logged: Readonly<LoggedImpEvent>): Promise<boolean> => {
      const imps = await match(logged)
        .with({ ev: P.union('ImpAdded', 'ImpChanged') }, (changed) => {
          const attributes = toImpAttributes(changed.imp);

          seen.set(attributes.id, attributes);

          return Promise.resolve([attributes]);
        })
        .with({ ev: 'ImpRemoved' }, (removed) => {
          seen.delete(removed.imp.id);

          return Promise.resolve([toImpAttributes(removed.imp)]);
        })
        .with({ ev: P.union('CheckpointAdded', 'CheckpointRemoved') }, (checkpoint) =>
          readIdentified(checkpoint.checkpoint.impId, checkpoint.seq),
        )
        .with({ ev: P.union('GovernorDecision', 'AgentExec') }, (named) => readNamed(named))
        .exhaustive();

      const now = readDecisionMs();

      return imps.length === 0
        ? isHostManager(principal, now)
        : imps.every((imp) => isImpVisible(principal, imp, 'read', now));
    };

    return {
      readHead: deps.imps.events.readHead,
      readLogID: deps.imps.events.readLogID,
      readAfter: deps.imps.events.readAfter,
      readSnapshot: async (head, logID) => {
        // a snapshot starts the reader's view over: the log a reset skipped may hold a removal
        // this reader never saw, and a removed imp must not answer for a name
        seen.clear();

        state.hasReadLog = false;

        const imps = await views.listCallerImps({ principal, nowMs: readDecisionMs() });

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
          return await readApiEvent(event, deps.imps.toApi, logID);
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
    stream: os.events.stream.handler((options) => {
      const caller = options.context.caller;

      return openEventStream({
        ...buildCallerReads(options.context.principal, deps.now),
        cursor: options.input ?? {},
        changes: deps.imps.events.changes,
        signal: mergeSignals(options.signal, options.context.ends),
        endsAt: caller.expiresAt,
      });
    }),

    list: os.events.list.handler((options) =>
      readEventPage(
        buildCallerReads(options.context.principal, () => options.context.nowMs),
        options.input,
        options.input.limit ?? LIST_LIMIT,
      ),
    ),
  };
}
