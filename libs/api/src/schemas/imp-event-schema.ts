import * as z from 'zod';
import { ApiActorSchema } from './api-call-schema';
import { CheckpointSchema } from './checkpoint-schema';
import { FallbackSchema } from './fallback-schema';
import { ImpSchema } from './imp-schema';
import { NameSchema } from './name-schema';

// A reader ignores event fields it does not know.
export const EVENT_VERSION = 1;

export const ImpChangeReasonSchema = z.enum([
  'booted',
  'woke',
  'slept',
  'stopped',
  'failed',

  'repaired',

  'adopted',
  'held',
  'restored',

  'resized',

  'updated',

  'exposed',

  'released',
]);

export type ImpChangeReason = z.infer<typeof ImpChangeReasonSchema>;

export const ImpEventDetailSchema = z
  .object({
    durationMs: z.int().nonnegative().optional(),

    prepareMs: z.int().nonnegative().optional(),

    trigger: z.string().optional(),
    coldBootReason: z.string().optional(),

    // why a wake that fell back to a fresh boot could not use its memory
    fallback: FallbackSchema.optional(),

    steps: z.record(z.string(), z.int()).readonly().optional(),

    released: z.int().positive().optional(),

    memFileMib: z.int().nonnegative().optional(),

    // on the first boot of an imp that took a new identity from a running fork's memory or from a
    // boot template
    restoredFrom: z.enum(['fork', 'template']).optional(),
  })
  .readonly();

export type ImpEventDetail = z.infer<typeof ImpEventDetailSchema>;

const SeqSchema = z.int().nonnegative();

// oxlint-disable-next-line id-length -- `v` is the event format's version field
const envelope = { v: z.literal(EVENT_VERSION), at: z.date(), seq: SeqSchema, logID: z.string() };

// The imp an event names, by its ID. A name is no one imp's, since a project can hold the name too.
// Absent on an event logged before impd stored the ID.
const IMP_ID_FIELD = z.string().optional();

export const GOVERNOR_DECISION_FIELDS = {
  ev: z.literal('GovernorDecision'),
  decision: z.enum(['admitted', 'refused', 'slept']),
  name: NameSchema,
  trigger: z.string(),
  usedMib: z.int().nonnegative(),
  budgetMib: z.int().positive(),
  reserveMib: z.int().nonnegative().optional(),
  neededMib: z.int().nonnegative().optional(),

  // A count, never names, because not every reader of the stream may see
  // those imps.
  protectedCount: z.int().nonnegative().optional(),
};

export const AGENT_EXEC_FIELDS = {
  ev: z.literal('AgentExec'),
  name: NameSchema,
  actor: ApiActorSchema,
  actorName: z.string(),
  tty: z.boolean(),
  command: z.string(),
};

export const BROKER_SETUP_FAILED_FIELDS = {
  ev: z.literal('broker.setup-failed'),
  name: NameSchema,
  reason: z.string(),
};

export const ImpEventSchema = z.discriminatedUnion('ev', [
  z.object({
    ...envelope,
    ev: z.literal('ImpAdded'),

    // `appeared`: the imp came into the caller's sight, or arrived from another host
    reason: z.enum(['created', 'appeared']),
    imp: ImpSchema,
  }),
  z.object({
    ...envelope,
    ev: z.literal('ImpChanged'),
    reason: ImpChangeReasonSchema,
    imp: ImpSchema,
    detail: ImpEventDetailSchema.optional(),
  }),

  z.object({ ...envelope, ev: z.literal('ImpRemoved'), imp: ImpSchema }),
  z.object({
    ...envelope,
    ev: z.literal('CheckpointAdded'),
    name: NameSchema,
    impID: IMP_ID_FIELD,
    checkpoint: CheckpointSchema,
  }),
  z.object({
    ...envelope,
    ev: z.literal('CheckpointRemoved'),
    name: NameSchema,
    impID: IMP_ID_FIELD,
    checkpoint: CheckpointSchema,
  }),

  z.object({ ...envelope, ...GOVERNOR_DECISION_FIELDS, impID: IMP_ID_FIELD }),
  z.object({ ...envelope, ...AGENT_EXEC_FIELDS, impID: IMP_ID_FIELD }),

  // A move takes the imp from its owner, or gives it back. ImpRemoved follows once another host has
  // the imp.
  z.object({
    ...envelope,
    ev: z.enum(['MoveStarted', 'MoveAborted']),
    name: NameSchema,
    impID: z.string(),
  }),

  // a start could not install this host's certificate, so programs that already run in the imp may
  // have no working proxy
  z.object({ ...envelope, ...BROKER_SETUP_FAILED_FIELDS, impID: IMP_ID_FIELD }),

  // the reader's cursor names no event this log still holds, so the reader takes a new snapshot
  z.object({ ...envelope, ev: z.literal('Reset') }),

  // the stream has read the log through this seq, past events this reader may not see; a reader
  // resumes after it
  z.object({ ...envelope, ev: z.literal('Position') }),
]);

export type ImpEvent = z.infer<typeof ImpEventSchema>;

export const EventCursorSchema = z.strictObject({
  after: SeqSchema,
  logID: z.string().optional(),
});

export type EventCursor = z.infer<typeof EventCursorSchema>;

export const EventSnapshotSchema = z.object({
  imps: z.array(ImpSchema),

  // the log's end before the imps were read, for the stream that goes on from here
  position: z.object({ after: SeqSchema, logID: z.string() }),
});

export type EventSnapshot = z.infer<typeof EventSnapshotSchema>;

export const EventPageSchema = z.object({
  events: z.array(ImpEventSchema),
  after: SeqSchema,
  logID: z.string(),
  hasMore: z.boolean(),
});

export type EventPage = z.infer<typeof EventPageSchema>;
