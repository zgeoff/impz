import * as z from 'zod';

export const JsonSchema = z.json();
export const RefusalSchema = z.object({ code: z.string(), message: z.string() });

export type Refusal = z.infer<typeof RefusalSchema>;

export const TicketAskSchema = z.strictObject({ ticket: z.uuid() });

export const WantedSchema = z.strictObject({
  name: z.string(),
  project: z.string().nullable(),
  servicePorts: z.record(z.string(), z.int()),
});

export const OpenAskSchema = z.strictObject({
  ticket: z.uuid(),
  impID: z.uuid(),
  wanted: WantedSchema,
});

export const DropAskSchema = z.strictObject({ ticket: z.uuid(), why: RefusalSchema });
export const FileAskSchema = z.strictObject({ ticket: z.uuid(), digest: z.string() });
export const LeftSchema = z.array(z.strictObject({ what: z.string(), why: z.string() }));
export const DoneAskSchema = z.strictObject({ ticket: z.uuid(), left: LeftSchema });
const RefusedAnswerSchema = RefusalSchema.extend({ kind: z.literal('refused') });
const HeardSchema = z.object({ kind: z.literal('heard') });

export const HeardAnswerSchema = z.discriminatedUnion('kind', [HeardSchema, RefusedAnswerSchema]);

export const AcceptAnswerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('moved'), rights: z.json() }),
  z.object({ kind: z.literal('aborted'), why: RefusalSchema }),

  // nothing is decided: ask again
  z.object({ kind: z.literal('not-yet') }),
  RefusedAnswerSchema,
]);

const MovedFilesSchema = z.strictObject({
  id: z.string(),
  kind: z.string(),
  origin: z.uuid().nullable(),
  diskBytes: z.int(),
  createdAtMs: z.int(),
  sealed: z.strictObject({ digest: z.string(), bytes: z.int() }),
});

export const MoveIndexSchema = z.strictObject({
  copy: z.json(),

  // oldest first, and the imp's own disk last
  files: z.array(MovedFilesSchema).min(1),
});

export type MoveIndex = z.infer<typeof MoveIndexSchema>;

export const IndexAnswerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('index'), index: MoveIndexSchema }),
  RefusedAnswerSchema,
]);
