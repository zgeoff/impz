import { GrantFilterSchema, GrantScopeInputSchema } from '@impz/api';
import * as z from 'zod';

const RepoPinSchema = z.object({ name: z.string(), id: z.number() }).readonly();

// A later impd may narrow a scope with a key this one doesn't know, and dropping that key would
// restore the grant wider. Such a scope, one of a kind it doesn't know, or one from an impd whose
// scopes named no owner, reads as null, and the restore skips its grant.
const StoredScopeSchema = z.union([
  GrantScopeInputSchema,
  z.record(z.string(), z.unknown()).transform(() => null),
]);

// A grant that carries a scope, in a list of its own, so an impd from before scopes drops it
// instead of granting the whole installation. Other fields it doesn't know are read, because a
// header and a manifest are stored data.
export const ScopedGrantSchema = z
  .object({
    secret: z.string(),
    filter: GrantFilterSchema.nullable(),
    scope: StoredScopeSchema,

    // the source secret's binding; the restore skips the grant when the target's secret differs
    clientId: z.string(),
    permissions: z.record(z.string(), z.string()).nullable(),

    // the repo IDs the source grant has seen; null for a grant that no mint has pinned yet
    repoPins: z.array(RepoPinSchema).readonly().nullable().default(null),
  })
  .readonly();

export type ScopedGrant = z.infer<typeof ScopedGrantSchema>;
