import { AccessGrantInputSchema, ScopeSchema } from '@impz/api';
import * as z from 'zod';

const GrantableSchema = z.strictObject({ name: z.string(), generation: z.string() });

const TokenSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  secretHash: z.string(),
  scope: ScopeSchema,
  imps: z.array(z.string()).nullable(),

  // null for a token from before grants
  grants: z.array(AccessGrantInputSchema).min(1).nullable(),
  grantable: z.array(GrantableSchema),
  imageRefPrefix: z.string().nullable(),
  createdAtMs: z.int(),
});

const TokenKeySchema = z.strictObject({
  id: z.string(),
  tokenId: z.string(),
  fingerprint: z.string(),
  publicKey: z.string(),
  comment: z.string(),
  createdAtMs: z.int(),
});

// The part is stored for good, and refuses a field it doesn't know: a token whose new limit was
// dropped would reach more than it did.
export const AccessPartSchema = z
  .strictObject({
    tokens: z.array(TokenSchema).readonly(),
    keys: z.array(TokenKeySchema).readonly(),
  })
  .readonly();
