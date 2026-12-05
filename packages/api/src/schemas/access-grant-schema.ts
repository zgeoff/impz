import * as z from 'zod';
import { SelectorSchema } from './selector-schema';
import { ScopeSchema } from './token-schema';

// Named apart from the secret-grant `Grant` that this package already exports. 'self' reaches only
// the principal's own imp.
export const AccessGrantSchema = z.object({
  scope: ScopeSchema,
  on: z.union([z.literal('all'), z.literal('self'), SelectorSchema]),
});

export type AccessGrant = z.infer<typeof AccessGrantSchema>;
