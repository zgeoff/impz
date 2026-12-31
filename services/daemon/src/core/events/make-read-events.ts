import { readEventHead, readEventsAfter, readLogID } from '@impz/durable';
import type { StoredEvent as StoredRow } from '@impz/durable';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { Transactions } from '../tables/create-transactions';
import { buildRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';
import type { Trx } from '../tables/types';
import type { EventPosition } from './events';

type Placed<Event> = Event & { readonly atMs: number; readonly position: EventPosition };

type ReadEvents<Event> = (
  after: EventPosition | null,
  limit: number,
  trx?: Trx,
) => Promise<{ readonly events: readonly Placed<Event>[]; readonly next: EventPosition } | Refused>;

// `toEvent` answers null for a row that is no event of this reader's
export function makeReadEvents<Event extends object>(
  transactions: Pick<Transactions, 'read'>,
  toEvent: (row: StoredRow) => Event | null,
): ReadEvents<Event> {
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
    const events: Placed<Event>[] = [];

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
