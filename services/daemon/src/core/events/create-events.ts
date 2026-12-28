import type { ImpChangeReason, ImpEventDetail } from '@impz/api';
import { ImpStateSchema } from '@impz/api';
import { appendEvent, readEventHead, readEventsAfter, readLogID } from '@impz/durable';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { appendImpChange } from '../../platform/db/append-imp-change';
import { DefinitionSchema } from '../definition/definition-schema';
import type { Transaction, Transactions } from '../tables/create-transactions';
import { buildRefused } from '../tables/refused';
import type { ImpID, Trx } from '../tables/types';
import type { Imp } from '../write-imp/imp';
import { readCoreImp } from '../write-imp/read-core-imp';
import type { Activity } from '../write-imp/read-core-imp';
import type { EventPosition, Events, NewEvent, StoredEvent } from './events';

const RefusalSchema = z.object({
  kind: z.literal('refused'),
  code: z.string(),
  message: z.string(),
});

const ImpSchema = DefinitionSchema.extend({
  id: z.string().transform((id) => toTagged<ImpID>(id)),
  state: ImpStateSchema,
  error: z.string().nullable(),
  vmID: z.string().nullable(),
  slot: z.number(),
  claim: z
    .object({
      ownerMay: z.enum(['run', 'keep', 'remove']),
      isHidden: z.boolean(),
      refusal: RefusalSchema,
    })
    .nullable(),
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

export function createEvents(transactions: Transactions, activity: Activity) {
  const events: Events = {
    append: (trx, event) =>
      transactions.write(trx, async (current) => {
        const imp =
          event.impID === null ? null : await readCoreImp(current.db, event.impID, activity);

        await append(current, event, imp?.imp ?? null, null);
      }),
    read: async (after, limit, trx) => {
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
      const entries: StoredEvent[] = [];

      do {
        const page = await readEventsAfter(db, {
          after: cursor,
          limit: Math.max(1, limit - entries.length),
        });

        if (page.kind === 'reset') {
          return expired();
        }

        if (limit === 0 || page.events.length === 0) {
          break;
        }

        for (const row of page.events) {
          cursor = row.seq;

          if (row.kind !== 'core.event') {
            continue;
          }

          const parsed = PayloadSchema.safeParse(row.payload);

          const payload = parsed.success
            ? parsed.data
            : { kind: 'Unreadable', body: { impID: row.targetId }, imp: null, was: null };

          entries.push({ ...payload, atMs: row.at, position: toPosition(logID, cursor) });
        }
      } while (cursor < head && entries.length < limit);

      return { events: entries, next: toPosition(logID, cursor) };
    },
    follow: transactions.follow,
  };

  return {
    events,
    appendChange: (trx: Trx, id: ImpID, reason: ImpChangeReason, detail?: ImpEventDetail) =>
      transactions.write(trx, async (current) => {
        const value = await readCoreImp(current.db, id, activity);

        invariant(value, 'Cannot append an event for a missing imp.');

        current.markMutation();

        await appendImpChange(current.db, current.atMs, value.row, { reason, detail });

        await append(
          current,
          { kind: reason, impID: id, body: z.json().parse(detail ?? {}) },
          value.imp,
          null,
        );
      }),
    record: (current: Transaction, was: Imp, imp: Imp) =>
      append(current, { kind: 'updated', impID: imp.id, body: {} }, imp, was),
  };
}

async function append(current: Transaction, event: NewEvent, imp: Imp | null, was: Imp | null) {
  await appendEvent(current.db, {
    kind: 'core.event',
    at: current.atMs,
    targetId: event.impID,
    operationId: null,
    payload: PayloadSchema.parse({ kind: event.kind, body: event.body, imp, was }),
  });

  current.markEvent();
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
