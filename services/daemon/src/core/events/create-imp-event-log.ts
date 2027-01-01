import { createChangeSignal, readEventHead, readLogID, tailEvents } from '@impz/durable';
import type { ChangeSignal } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import { P, match } from 'ts-pattern';
import { createEventBus } from '../../platform/db/event-bus';
import type { EventBus } from '../../platform/db/event-bus';
import type { DatabaseLog, ImpQueries, ImpTransaction } from '../../platform/db/open-database';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { readImpById } from '../rows/list-imps';
import { commitImpWrites } from '../rows/observe-imp-writes';
import { appendImpEvent } from './append-imp-event';
import type { ImpLogEntry, LoggedImpEvent } from './imp-log-entry';
import { readImpEventsAfter } from './read-imp-events-after';
import type { ImpEventsAfter } from './read-imp-events-after';

// It answers null for an entry that is no fact of the core's.
type ReadCorePart = (trx: ImpTransaction, entry: Readonly<ImpLogEntry>) => Promise<object | null>;

export interface ImpEventLog extends DatabaseLog {
  readonly coreEvents: EventBus<void>;

  // The core hands over its reader when it opens, and the newest core on a database takes over.
  readonly setCoreReader: (read: ReadCorePart) => void;
  readonly readCorePart: ReadCorePart;

  // impd's own followers share one cursor, taken at start, so a new follower may get events
  // committed before it subscribed
  readonly subscribe: EventBus<LoggedImpEvent>['subscribe'];

  // for an event no row of impd's describes, such as a decision of the RAM governor; it logs a
  // failure and never rejects
  readonly write: (entry: Readonly<ImpLogEntry>, at: number) => Promise<void>;

  readonly readHead: () => Promise<number>;
  readonly readLogID: () => Promise<string>;
  readonly readAfter: (after: number, limit: number) => Promise<ImpEventsAfter>;
}

export function createImpEventLog(db: ImpQueries, now: () => number): ImpEventLog {
  const changes = createChangeSignal();
  const followers = createEventBus<LoggedImpEvent>();

  const controller = new AbortController();

  const state: { following: Promise<void> | null; readCorePart: ReadCorePart } = {
    following: null,
    readCorePart: () => Promise.resolve(null),
  };

  const log: ImpEventLog = {
    changes,
    coreEvents: createEventBus<void>(),
    setCoreReader: (read) => {
      state.readCorePart = read;
    },
    readCorePart: (trx, entry) => state.readCorePart(trx, entry),
    subscribe: followers.subscribe,
    now,
    write: async (entry, at) => {
      try {
        // in one transaction, so no change of who may see the imp lands between the two
        await commitImpWrites({ transaction: () => db.transaction(), log }, async (trx) => {
          const complete = await readCompleteEntry(trx, entry);

          await appendImpEvent(trx, complete, at);
        });

        changes.notify();
      } catch (error) {
        getImpdLogger('events').warning('failed to write a {ev} event: {error}', {
          ev: entry.ev,
          error: getErrorMessage(error),
        });
      }
    },
    readHead: () => readEventHead(db),
    readLogID: () => readLogID(db),
    readAfter: (after, limit) => readImpEventsAfter(db, { after, limit }),
    start: async () => {
      const head = await readEventHead(db);

      state.following = runFollower(db, { changes, followers, signal: controller.signal }, head);
    },
    stop: async () => {
      controller.abort();

      await state.following;
    },
  };

  return log;
}

// A writer names the imp by its ID alone, and the log keeps the imp as it is now, because a later
// read can't tell who could see it then. An imp whose row has gone leaves the entry as it is.
function readCompleteEntry(db: ImpQueries, entry: Readonly<ImpLogEntry>): Promise<ImpLogEntry> {
  return match(entry)
    .returnType<Promise<ImpLogEntry>>()
    .with({ ev: P.union('MoveStarted', 'MoveAborted') }, (moved) => Promise.resolve(moved))
    .with(
      { ev: P.union('GovernorDecision', 'AgentExec', 'broker.setup-failed') },
      async (named) => {
        const imp =
          named.imp ?? (named.impId === null ? undefined : await readImpById(db, named.impId));

        return imp === undefined ? named : { ...named, imp };
      },
    )
    .with(
      {
        ev: P.union('ImpAdded', 'ImpChanged', 'ImpRemoved', 'CheckpointAdded', 'CheckpointRemoved'),
      },
      (written) => Promise.resolve(written),
    )
    .exhaustive();
}

interface FollowerParts {
  readonly changes: ChangeSignal;
  readonly followers: EventBus<LoggedImpEvent>;
  readonly signal: AbortSignal;
}

const READ_LIMIT = 500;

async function runFollower(db: ImpQueries, parts: FollowerParts, head: number): Promise<void> {
  let after = head;

  while (!parts.signal.aborted) {
    const tail = tailEvents({
      changes: parts.changes,
      readAfter: (cursor) => readImpEventsAfter(db, { after: cursor, limit: READ_LIMIT }),
      after,
      signal: parts.signal,
      onReadError: (error) => {
        getImpdLogger('events').warning("impd's own followers failed to read the log: {error}", {
          error: getErrorMessage(error),
        });
      },
    });

    let step = await tail.next();

    while (step.done !== true) {
      for (const event of step.value) {
        parts.followers.publish(event);
      }

      step = await tail.next();
    }

    if (step.value === null) {
      return;
    }

    getImpdLogger('events').warning("a prune passed impd's own followers at {seq}", {
      seq: step.value.prunedThrough,
    });

    after = step.value.prunedThrough;
  }
}
