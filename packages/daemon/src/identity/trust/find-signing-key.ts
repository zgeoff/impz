import { createPublicKey, verify } from 'node:crypto';
import type { HostKey } from '@impz/api';
import { buildSignatureBase } from './build-signature-base';
import type { SignatureInput, SignedMessage } from './types';

interface SignedMessageClaim {
  readonly message: Readonly<SignedMessage>;

  // the request that a response answers
  readonly request: Readonly<SignedMessage> | null;
  readonly input: Readonly<SignatureInput>;
  readonly signature: Uint8Array;
}

// The key, of those given, that signed exactly what the message carries of the covered
// components; null when none did.
export function findSigningKey(
  claim: Readonly<SignedMessageClaim>,
  keys: readonly HostKey[],
): HostKey | null {
  const built = buildSignatureBase(
    claim.message,
    claim.request,
    claim.input.components,
    claim.input.text,
  );

  if (built.kind === 'missing') {
    return null;
  }

  const data = new TextEncoder().encode(built.base);

  return (
    keys.find((key) => {
      try {
        return verify(null, data, createPublicKey({ key, format: 'jwk' }), claim.signature);
      } catch {
        return false;
      }
    }) ?? null
  );
}
