import { isRecord } from '@zgeoff/std';
import * as z from 'zod';

const FetchRepositorySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('registry') }),
  z.object({
    kind: z.literal('peer'),
    url: z.string(),
    issuer: z.string(),

    // the ID of the ticket whose secret every read of the peer presents, read afresh at each dial
    ticketId: z.string(),
  }),
]);

const FetchParamsFieldsSchema = z.object({
  requestId: z.string(),
  name: z.string(),
  repository: FetchRepositorySchema,
  holder: z.string(),
  tags: z.enum(['keep', 'drop']),

  // the byte limit of the set, kept with the params so a restart enforces the same one
  maxBytes: z.int().nonnegative().nullable().default(null),

  // the most room the staging holds, kept with the params as the limit is; null holds what the
  // fresh layers declare
  roomBytes: z.int().nonnegative().nullable().default(null),

  // The move-disk as a `zfs send` stream, received under this quota, whose disk image has this
  // length. Null takes no stream, and refuses a set that carries one.
  stream: z
    .object({ quotaBytes: z.int().positive(), diskBytes: z.int().positive() })
    .nullable()
    .default(null),

  // The checkpoint history the set must carry: its layer count and the most bytes they declare.
  // Null refuses a set that carries a history.
  history: z
    .object({ layers: z.int().nonnegative(), maxBytes: z.int().nonnegative() })
    .nullable()
    .default(null),

  // the digest of the one index the fetch takes, or null to take the one it reads
  indexDigest: z.string().nullable().default(null),
});

// The stored params of a fetch. Params that an older impd stored name the registry as
// `repositoryKind`, and no peer was ever stored that way.
export const FetchParamsSchema = z.preprocess((value) => {
  if (isRecord(value) && 'repositoryKind' in value && !('repository' in value)) {
    const { repositoryKind, ...rest } = value;

    return { ...rest, repository: { kind: repositoryKind } };
  }

  return value;
}, FetchParamsFieldsSchema);

export type FetchParams = z.infer<typeof FetchParamsFieldsSchema>;
