import * as z from 'zod';
import { TokenInputsSchema } from './token-inputs-schema';

// what the provider keeps in state: the inputs and impd's answers
export const TokenStateSchema = TokenInputsSchema.extend({
  secret: z.string().optional(),
  sshKeyFingerprints: z.array(z.string()).default([]),
});
