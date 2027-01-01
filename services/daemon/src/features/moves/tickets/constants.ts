import * as z from 'zod';
import { buildRefused } from '../../../core/tables/refused';
import type { Json } from '../../../core/tables/types';

// also the answer about a ticket of another host, which the caller learns nothing of
export const NO_TICKET = buildRefused('NO_TICKET', 'this host has no such ticket');

// how long a host still tells of a move that ended
export const TOLD_MS = 30 * 86_400_000;
const JsonSchema: z.ZodType<Json> = z.json();

export const ErrorSchema = z.object({ code: z.string(), message: z.string() });
export const LeftListSchema = z.array(z.object({ what: z.string(), why: z.string() })).readonly();

const WantedNameSchema = z.object({
  name: z.string(),
  project: z.string().nullable(),
  servicePorts: z.record(z.string(), z.int()),
});

const MoveAskSchema = z.object({ wanted: WantedNameSchema, bytes: z.int().nonnegative() });
const TicketAskSchema = z.object({ ticket: z.uuid() });
const HeardSchema = z.object({ kind: z.literal('heard') });

// What each call carries both ways. A refusal takes the place of any answer.
export const PEER_CALLS = {
  check: {
    ask: MoveAskSchema,
    answer: z.object({ facts: z.record(z.string(), JsonSchema) }),
  },
  open: { ask: MoveAskSchema.extend({ ticket: z.uuid(), impID: z.uuid() }), answer: HeardSchema },
  accept: {
    ask: TicketAskSchema,
    answer: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('moved'), rights: JsonSchema }),
      z.object({ kind: z.literal('aborted'), why: ErrorSchema }),
      z.object({ kind: z.literal('not-yet') }),
    ]),
  },
  done: { ask: TicketAskSchema.extend({ left: LeftListSchema }), answer: HeardSchema },
  drop: { ask: TicketAskSchema.extend({ why: ErrorSchema }), answer: HeardSchema },
} as const;

// the path of each call, with the call's name after it
export const PEER_CALL_PREFIX = '/move/';

export const PEER_READS = {
  index: '/move/set/index',
  blobPrefix: '/move/set/blob/',
} as const;

const BlobSchema = z.object({
  digest: z.string().regex(/^sha256:[a-f\d]{64}$/u),
  bytes: z.int().nonnegative(),
});

const MovedFilesSchema = z.object({
  id: z.string(),
  kind: z.enum(['checkpoint', 'move-disk']),
  origin: z.uuid().nullable(),
  wasPending: z.boolean(),
  diskBytes: z.int().positive(),
  createdAtMs: z.int(),

  // null for the imp's own disk, which only the digests of its blobs prove
  digest: z.string().nullable(),

  // what the guest's memory was saved with, which only the core reads, and the length of its file
  memory: z.object({ notes: JsonSchema, bytes: z.int().positive() }).nullable(),

  // the blocks in which the disk differs from the one before it, then the same of the memory file
  // and the whole state of the VM when there is memory
  blobs: z.array(BlobSchema).min(1).max(3),
});

export const MoveIndexSchema = z.object({
  copy: JsonSchema,
  start: z.enum(['stopped', 'sleeping']),

  // oldest first, and the imp's own disk last
  files: z.array(MovedFilesSchema).min(1),
  systemDrive: BlobSchema.nullable(),
});

export const OpenedSchema = z.object({ bytes: z.int() });

export const WhySchema = ErrorSchema.extend({
  // whether the source said it, which then needs no word of it
  isHeard: z.boolean().optional(),
});
