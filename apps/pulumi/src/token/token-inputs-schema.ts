import { ImageRefPrefixSchema, MAX_SSH_KEYS, NameSchema, NewTokenSchema } from '@impz/api';
import * as z from 'zod';
import { SecretRefSchema } from '../values';
import { buildKeyFingerprint } from './build-key-fingerprint';

const SshKeyLineSchema = z
  .string()
  .max(16_384)
  .refine((line) => buildKeyFingerprint(line) !== null, 'must be a full SSH public key line');

export const TokenInputsSchema = z.strictObject({
  name: NameSchema,
  scope: NewTokenSchema.shape.scope,
  imps: NewTokenSchema.shape.imps,
  grants: NewTokenSchema.shape.grants.refine(
    (grants) => grants === undefined || !grants.some((grant) => grant.on === 'self'),
    'a token may not hold a self grant',
  ),
  grantable: z.array(SecretRefSchema).max(32).optional(),
  imageRefPrefix: ImageRefPrefixSchema.optional(),
  sshKeys: z.array(SshKeyLineSchema).max(MAX_SSH_KEYS).optional(),
});
