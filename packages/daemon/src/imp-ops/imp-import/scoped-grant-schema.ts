import { GrantFilterSchema, GrantScopeSchema } from '@impz/api';
import * as z from 'zod';

// A grant that carries a scope, in a list of its own, so an impd from before scopes drops it
// instead of granting the whole installation. Fields it doesn't know are read, because a header
// and a manifest are stored data.
export const ScopedGrantSchema = z
  .object({
    secret: z.string(),
    filter: GrantFilterSchema.nullable(),
    scope: GrantScopeSchema,

    // the source secret's binding; the restore skips the grant when the target's secret differs
    clientId: z.string(),
    installationId: z.string(),
    permissions: z.record(z.string(), z.string()).nullable(),
  })
  .readonly();

export type ScopedGrant = z.infer<typeof ScopedGrantSchema>;
