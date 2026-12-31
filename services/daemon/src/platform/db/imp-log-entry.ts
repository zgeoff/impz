import {
  AGENT_EXEC_FIELDS,
  BROKER_SETUP_FAILED_FIELDS,
  GOVERNOR_DECISION_FIELDS,
  ImpChangeReasonSchema,
  ImpEventDetailSchema,
  ImpKindSchema,
  ImpStateSchema,
  LabelsSchema,
  PrincipalIdSchema,
} from '@impz/api';
import * as z from 'zod';
import type { ImpRecord } from './list-imps';
import { ServicePortsSchema } from './service-ports-schema';
import { ClaimViewSchema } from './to-imp-claim';

// epoch milliseconds: z.iso.datetime refuses the six-digit year of a lease with no end
const StoredDateSchema = z.codec(z.number(), z.date(), {
  decode: (epochMs) => new Date(epochMs),
  encode: (date) => date.getTime(),
});

// a row written before a field joined the record lacks it, so a new field needs a default here
const StoredImpSchema = z.object({
  id: z.string(),
  name: z.string(),
  imageName: z.string().nullable().default(null),
  imageArtifactId: z.string().nullable().default(null),
  imageDigest: z.string(),
  state: ImpStateSchema,
  kind: ImpKindSchema,
  vcpus: z.int(),
  memoryMib: z.int(),
  maxMemoryMib: z.int(),
  slot: z.int(),
  ip: z.string(),
  createdAt: StoredDateSchema,
  lastActiveAt: StoredDateSchema,
  lastRequestAt: StoredDateSchema.nullable(),
  sleptAt: StoredDateSchema.nullable(),
  sleepVMID: z.string().nullable().optional(),
  holdUntil: StoredDateSchema.nullable(),
  error: z.string().nullable(),
  diskChangedAtMs: z.number().nullable().default(null),
  hasOopsHold: z.boolean(),
  oopsBootId: z.string().nullable(),
  vmId: z.string().nullable().default(null),
  firecrackerVersion: z.string().nullable(),
  httpPort: z.int(),
  diskBytes: z.number(),
  isDiskGrowPending: z.boolean(),
  cpu: z.object({ limit: z.number().nullable(), weight: z.number() }),
  wakeCount: z.int(),
  jailUid: z.int().nullable(),
  awakeMs: z.number(),
  awakeSince: StoredDateSchema.nullable(),
  isIdentityResetPending: z.boolean(),
  isBackedUp: z.boolean(),
  moveState: z.enum(['sending', 'receiving', 'moved']).nullable(),
  moveTicketId: z.string().nullable().default(null),
  claim: ClaimViewSchema.optional(),
  owner: PrincipalIdSchema.nullable().default(null),
  project: z.string().nullable().default(null),
  labels: LabelsSchema.default({}),
  servicePorts: ServicePortsSchema.default({}),
}) satisfies z.ZodType<ImpRecord>;

const StoredCheckpointSchema = z.object({
  id: z.string(),
  impId: z.string(),
  label: z.string().nullable(),
  createdAt: StoredDateSchema,
  sizeBytes: z.number().nullable(),
  diskBytes: z.number(),
  storageKey: z.string().default(''),
});

export type LoggedCheckpoint = z.output<typeof StoredCheckpointSchema>;

const StoredImpIdSchema = z.string().nullable().default(null);

// The imp as it was when impd logged the event, which decides who may see the event. An event of no
// imp, and a row logged before the imp joined the entry, has none.
const NAMED_IMP_FIELDS = { imp: StoredImpSchema.optional() };

export const ImpLogEntrySchema = z.discriminatedUnion('ev', [
  z.object({ ev: z.literal('ImpAdded'), imp: StoredImpSchema }),
  z.object({
    ev: z.literal('ImpChanged'),
    imp: StoredImpSchema,
    reason: ImpChangeReasonSchema,
    detail: ImpEventDetailSchema.optional(),

    // The host label the imp held before a change that gave it another. impd's own followers read
    // it, and the API's form of the event leaves it out.
    fromHostLabel: z.string().optional(),

    // The imp before a change to a field that decides who may see it. impd's feed judges a caller's
    // sight on both, and the API's form of the event leaves it out.
    was: StoredImpSchema.optional(),
  }),
  z.object({ ev: z.literal('ImpRemoved'), imp: StoredImpSchema }),
  z.object({
    ev: z.enum(['CheckpointAdded', 'CheckpointRemoved']),
    name: z.string(),
    checkpoint: StoredCheckpointSchema,
    ...NAMED_IMP_FIELDS,
  }),

  // Any name reads back, so impd's own followers see an event the API's name rule refuses. The
  // imp's ID says whose event it is, and a row logged before the ID joined the entry has none.
  z.object({
    ...GOVERNOR_DECISION_FIELDS,
    name: z.string(),
    impId: StoredImpIdSchema,
    ...NAMED_IMP_FIELDS,
  }),
  z.object({
    ...AGENT_EXEC_FIELDS,
    name: z.string(),
    impId: StoredImpIdSchema,
    ...NAMED_IMP_FIELDS,
  }),
  z.object({
    ev: z.enum(['MoveStarted', 'MoveAborted']),
    name: z.string(),
    impId: z.string(),
    ...NAMED_IMP_FIELDS,
  }),
  z.object({
    ...BROKER_SETUP_FAILED_FIELDS,
    name: z.string(),
    impId: StoredImpIdSchema,
    ...NAMED_IMP_FIELDS,
  }),
]);

export type ImpLogEntry = z.output<typeof ImpLogEntrySchema>;

export type StoredImpLogEntry = z.input<typeof ImpLogEntrySchema>;

export type LoggedImpEvent = ImpLogEntry & { readonly seq: number; readonly at: Date };
