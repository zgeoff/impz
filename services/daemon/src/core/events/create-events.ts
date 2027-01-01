import type { ImpChangeReason, ImpEventDetail } from '@impz/api';
import invariant from 'tiny-invariant';
import { appendImpChange } from '../../platform/db/append-imp-change';
import { readImpById } from '../../platform/db/list-imps';
import type { Transactions } from '../tables/create-transactions';
import type { ImpID, Trx } from '../tables/types';
import { readCoreImp } from '../write-imp/read-core-imp';
import type { Activity } from '../write-imp/read-core-imp';
import { appendCoreEvent } from './append-core-event';
import type { Events } from './events';
import { makeReadEvents } from './make-read-events';
import { toCoreEvent } from './to-core-event';

export function createEvents(transactions: Transactions, activity: Activity) {
  const events: Events = {
    append: (trx, event) =>
      transactions.write(trx, async (current) => {
        const imp =
          event.impID === null ? null : await readCoreImp(current.db, event.impID, activity);

        await appendCoreEvent(current.db, current.atMs, {
          ...event,
          imp: imp?.imp ?? null,
          was: null,
        });

        current.markEvent();
      }),
    read: makeReadEvents(transactions, toCoreEvent),
    follow: transactions.follow,
  };

  return {
    events,
    appendChange: (trx: Trx, id: ImpID, reason: ImpChangeReason, detail?: ImpEventDetail) =>
      transactions.write(trx, async (current) => {
        const row = await readImpById(current.db, id);

        invariant(row, 'Cannot append an event for a missing imp.');

        current.markMutation();

        await appendImpChange(current.db, current.atMs, row, { reason, detail });
      }),
  };
}
