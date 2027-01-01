import { readEventHead, readEventsAfter, readLogID } from '@impz/durable';
import type { StoredEvent as StoredRow } from '@impz/durable';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { Transactions } from '../tables/create-transactions';
import { buildRefused } from '../tables/refused';
import type { EventPosition, Events, StoredEvent } from './events';
import type { UnplacedEvent } from './to-core-event';

// `toEvent` answers null for a row that is no event of the core's
export function makeReadEvents(
  transactions: Pick<Transactions, 'read'>,
  toEvent: (row: StoredRow) => UnplacedEvent | null,
): Events['read'] {
  return async (after, limit, trx) => {
    const db = transactions.read(trx);

    invariant(Number.isSafeInteger(limit) && limit >= 0, 'Invalid event limit.');

    const logID = await readLogID(db);
    const head = await readEventHead(db);

    if (after === null) {
      return { events: [], next: toPosition(logID, head) };
    }

    const seq = Number(after.slice(logID.length + 1));

    if (!Number.isSafeInteger(seq) || seq < 0 || seq > head || toPosition(logID, seq) !== after) {
      return expired();
    }

    let cursor = seq;
    const events: StoredEvent[] = [];

    do {
      const page = await readEventsAfter(db, {
        after: cursor,
        limit: Math.max(1, limit - events.length),
      });

      if (page.kind === 'reset') {
        return expired();
      }

      if (limit === 0 || page.events.length === 0) {
        break;
      }

      for (const row of page.events) {
        cursor = row.seq;

        const event = toEvent(row);

        if (event !== null) {
          events.push({ ...event, atMs: row.at, position: toPosition(logID, cursor) });
        }
      }
    } while (cursor < head && events.length < limit);

    return { events, next: toPosition(logID, cursor) };
  };
}

function toPosition(logID: string, seq: number) {
  return toTagged<EventPosition>(`${logID}/${String(seq)}`);
}

function expired() {
  return buildRefused(
    'POSITION_LOST',
    'This event position is gone. Read a new snapshot and resume from its position.',
  );
}
