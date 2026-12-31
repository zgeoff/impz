import * as z from 'zod';
import { ImpSchema } from './imp-schema';
import { SecretNameSchema } from './secret-schema';

/* @internal */
export const GrantNotCopiedReasonSchema = z.enum(['not-grantable', 'clash', 'no-secret']);

/* @internal */
export const GrantNotCopiedSchema = z.object({
  secret: SecretNameSchema,
  reason: GrantNotCopiedReasonSchema,
});

export type GrantNotCopied = z.infer<typeof GrantNotCopiedSchema>;

export const ForkResultSchema = ImpSchema.extend({
  grantsNotCopied: z.array(GrantNotCopiedSchema).readonly().optional(),

  grantsError: z.string().optional(),
});

export type ForkResult = z.infer<typeof ForkResultSchema>;
