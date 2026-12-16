import * as z from 'zod';
import { ScopeSchema } from './scope-schema';
import { SelectorInputSchema, SelectorSchema } from './selector-schema';

// Named apart from the secret-grant `Grant` that this package already exports. 'self' reaches only
// the principal's own imp.
export const AccessGrantSchema = z.object({
  scope: ScopeSchema,
  on: z.union([z.literal('all'), z.literal('self'), SelectorSchema]),
});

export const AccessGrantInputSchema = z.strictObject({
  scope: ScopeSchema,
  on: z.union([z.literal('all'), z.literal('self'), SelectorInputSchema]),
});

export type AccessGrant = z.infer<typeof AccessGrantSchema>;
