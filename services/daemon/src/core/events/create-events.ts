import type { ImpChangeReason, ImpEventDetail } from '@impz/api';
import { ImpStateSchema } from '@impz/api';
import type { StoredEvent as StoredRow } from '@impz/durable';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { appendImpChange } from '../../platform/db/append-imp-change';
import { readImpById } from '../../platform/db/list-imps';
import { ClaimViewSchema } from '../../platform/db/to-imp-claim';
import { DefinitionSchema } from '../definition/definition-schema';
import type { Transactions } from '../tables/create-transactions';
import type { ImpID, Trx } from '../tables/types';
import { readCoreImp } from '../write-imp/read-core-imp';
import type { Activity } from '../write-imp/read-core-imp';
import { appendCoreEvent } from './append-core-event';
import type { Events, StoredEvent } from './events';
import { makeReadEvents } from './make-read-events';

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

const ImpSchema = DefinitionSchema.extend({
  id: z.string().transform((id) => toTagged<ImpID>(id)),
  state: ImpStateSchema,
  error: z.string().nullable(),
  vmID: z.string().nullable(),
  slot: z.number(),
  claim: ClaimViewSchema.nullable(),
  lastActiveAtMs: z.number(),
  lastRequestAtMs: z.number().nullable(),
  awakeUntilMs: z.number().nullable(),
  createdAtMs: z.number(),
  madeWith: z.record(z.string(), z.json()).nullable(),
  diskChangedAtMs: z.number().nullable(),
  hasHostFaultHold: z.boolean().optional(),
  hostFaultBootID: z.string().nullable(),
  sleptAtMs: z.number().nullable(),
  wakes: z.number(),
  awakeMs: z.number(),
  isBusy: z.boolean(),
  uses: z.record(z.string(), z.number()),
}).transform((imp) => ({
  ...imp,
  hasHostFaultHold: imp.hasHostFaultHold ?? (imp.hostFaultBootID === null ? null : true),
}));

const PayloadSchema = z.object({
  imp: ImpSchema.nullable(),
  was: ImpSchema.nullable(),
  body: z.json(),
  kind: z.string(),
});

function toCoreEvent(row: StoredRow): Omit<StoredEvent, 'atMs' | 'position'> | null {
  if (row.kind !== 'core.event') {
    return null;
  }

  const parsed = PayloadSchema.safeParse(row.payload);

  return parsed.success
    ? parsed.data
    : { kind: 'Unreadable', body: { impID: row.targetId }, imp: null, was: null };
}
