import { hashSecret } from '../platform/secrets/hash-secret';
import { isSameDigest } from '../platform/secrets/is-same-digest';
import { mintOpaqueToken } from '../platform/secrets/mint-opaque-token';
import { parseOpaqueToken } from '../platform/secrets/parse-opaque-token';
import { formatKeyFingerprint, parsePublicKey } from '../platform/ssh/authorized-keys';
import type { CredentialTools } from '../services/access/auth/types';

export const CREDENTIAL_TOOLS: CredentialTools = {
  hashSecret,
  isSameDigest,
  mintOpaqueToken,
  parseOpaqueToken,
  parsePublicKey,
  formatKeyFingerprint,
};
