import { ImpStateSchema } from '@impz/api';
import type { StoredEvent as StoredRow } from '@impz/durable';
import { isRecord, toTagged } from '@zgeoff/std';
import * as z from 'zod';
import { ImpLogEntrySchema } from '../../platform/db/imp-log-entry';
import type { ImpRecord } from '../../platform/db/list-imps';
import { ClaimViewSchema } from '../../platform/db/to-imp-claim';
import { toJsonValue } from '../../platform/db/to-json-value';
import { DefinitionSchema } from '../definition/definition-schema';
import type { ImpID } from '../tables/types';
import type { Imp } from '../write-imp/imp';
import { buildCoreImp } from '../write-imp/read-core-imp';
import type { StoredEvent } from './events';
import { toCoreFact } from './to-core-fact';

const IMP_PART_FIELDS = {
  isBusy: z.boolean(),
  uses: z.record(z.string(), z.number()),
};

const ImpSchema = DefinitionSchema.extend({
  ...IMP_PART_FIELDS,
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

const ImpPartSchema = z.object({
  ...IMP_PART_FIELDS,
  coldBoots: DefinitionSchema.shape.coldBoots,
});

const CorePartSchema = z.object({
  imp: ImpPartSchema.nullable(),
  was: ImpPartSchema.nullable(),
});

export type UnplacedEvent = Omit<StoredEvent, 'atMs' | 'position'>;

// What a row of the log says to the core's own reader. Null for a row that is no event of the
// core's: a feature's entry, or a row from before the core had its part in one.
export function toCoreEvent(row: StoredRow): UnplacedEvent | null {
  if (row.kind === 'core.event') {
    const parsed = PayloadSchema.safeParse(row.payload);

    return parsed.success ? parsed.data : buildUnreadable(row);
  }

  if (!isRecord(row.payload) || row.payload['core'] === undefined) {
    return null;
  }

  const entry = ImpLogEntrySchema.safeParse(row.payload);
  const part = CorePartSchema.safeParse(row.payload['core']);
  const fact = entry.success ? toCoreFact(entry.data) : null;

  if (fact === null || !part.success) {
    return buildUnreadable(row);
  }

  return {
    kind: fact.event.kind,
    body: toJsonValue(fact.event.body),
    imp: buildImp(fact.imp, part.data.imp),
    was: buildImp(fact.was, part.data.was),
  };
}

function buildUnreadable(row: StoredRow): UnplacedEvent {
  return { kind: 'Unreadable', body: { impID: row.targetId }, imp: null, was: null };
}

function buildImp(
  record: ImpRecord | null,
  part: z.output<typeof ImpPartSchema> | null,
): Imp | null {
  if (record === null || part === null) {
    return null;
  }

  return buildCoreImp(record, part.coldBoots, {
    isBusy: () => part.isBusy,
    uses: () => part.uses,
  });
}
