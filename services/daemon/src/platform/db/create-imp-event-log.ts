import { createChangeSignal, readEventHead, readLogID } from '@impz/durable';
import type { ChangeSignal } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import { P, match } from 'ts-pattern';
import { getImpdLogger } from '../process/get-impd-logger';
import { appendImpEvent } from './append-imp-event';
import { createEventBus } from './event-bus';
import type { EventBus } from './event-bus';
import type { ImpLogEntry, LoggedImpEvent } from './imp-log-entry';
import { readImpById } from './list-imps';
import { commitImpWrites } from './observe-imp-writes';
import type { ImpQueries } from './open-database';
import { readImpEventsAfter } from './read-imp-events-after';
import type { ImpEventsAfter } from './read-imp-events-after';
import { tailImpEvents } from './tail-imp-events';
import type { ImpTransaction } from './with-imp-transaction';

// It answers false for an entry that the core has no event for.
type WriteCoreEvent = (
  trx: ImpTransaction,
  entry: Readonly<ImpLogEntry>,
  at: number,
) => Promise<boolean>;

export interface ImpEventLog {
  // a writer notifies after each commit; a reader of the table waits on it, and reads again
  readonly changes: ChangeSignal;
  readonly coreEvents: EventBus<void>;

  // The core hands over its writer when it opens, and the newest core on a database takes over.
  readonly setCoreWriter: (write: WriteCoreEvent) => void;
  readonly writeCoreEvent: WriteCoreEvent;

  // impd's own followers share one cursor, taken at start, so a new follower may get events
  // committed before it subscribed
  readonly subscribe: EventBus<LoggedImpEvent>['subscribe'];

  // impd's clock, which stamps each event a transaction appends
  readonly now: () => number;

  // for an event no row of impd's describes, such as a decision of the RAM governor; it logs a
  // failure and never rejects
  readonly write: (entry: Readonly<ImpLogEntry>, at: number) => Promise<void>;

  readonly readHead: () => Promise<number>;
  readonly readLogID: () => Promise<string>;
  readonly readAfter: (after: number, limit: number) => Promise<ImpEventsAfter>;

  // resolves once the follower holds its cursor, so it misses no write that comes after
  readonly start: () => Promise<void>;
  readonly stop: () => Promise<void>;
}

export function createImpEventLog(db: ImpQueries, now: () => number): ImpEventLog {
  const changes = createChangeSignal();
  const followers = createEventBus<LoggedImpEvent>();

  const controller = new AbortController();

  const state: { following: Promise<void> | null; writeCoreEvent: WriteCoreEvent } = {
    following: null,
    writeCoreEvent: () => Promise.resolve(false),
  };

  const log: ImpEventLog = {
    changes,
    coreEvents: createEventBus<void>(),
    setCoreWriter: (write) => {
      state.writeCoreEvent = write;
    },
    writeCoreEvent: (trx, entry, at) => state.writeCoreEvent(trx, entry, at),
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
    const tail = tailImpEvents({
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
