import {
  ImageRefPrefixSchema,
  ImpPatternSchema,
  MAX_SSH_KEYS,
  NameSchema,
  ScopeSchema,
} from '@impz/api';
import * as z from 'zod';
import { SecretRefSchema } from '../values';
import { buildKeyFingerprint } from './build-key-fingerprint';

const SshKeyLineSchema = z
  .string()
  .max(16_384)
  .refine((line) => buildKeyFingerprint(line) !== null, 'must be a full SSH public key line');

export const TokenInputsSchema = z.object({
  name: NameSchema,
  scope: ScopeSchema,
  imps: z.array(ImpPatternSchema).min(1).max(32).optional(),
  grantable: z.array(SecretRefSchema).max(32).optional(),
  imageRefPrefix: ImageRefPrefixSchema.optional(),
  sshKeys: z.array(SshKeyLineSchema).max(MAX_SSH_KEYS).optional(),
});

export type TokenInputs = z.infer<typeof TokenInputsSchema>;
