import { buildRequestComponents } from '../../features/moves/peers/build-request-components';
import { SIGNATURE_ALG, SIGNATURE_LABEL } from '../../features/moves/trust/constants';
import { findSignatureParam } from '../../features/moves/trust/find-signature-param';
import { parseSignature } from '../../features/moves/trust/parse-signature';
import { parseSignatureInput } from '../../features/moves/trust/parse-signature-input';
import type { SignatureInput } from '../../features/moves/trust/types';

// What a peer request says about its own signature, before any key checks it
export interface PeerClaim {
  readonly issuer: string;
  readonly nonce: string;
  readonly createdAtMs: number;
  readonly input: SignatureInput;
  readonly signature: Uint8Array;
}

export type ParsedPeerClaim =
  | { readonly kind: 'claim'; readonly claim: PeerClaim }
  | { readonly kind: 'refused'; readonly message: string };

// Reads the signature of a peer request, and refuses one that leaves out a field or a covered
// component that the request carries: a header that the signature does not cover could be changed
// on its way.
export function parsePeerClaim(headers: Readonly<Pick<Headers, 'get' | 'keys'>>): ParsedPeerClaim {
  const inputText = headers.get('signature-input');
  const signatureText = headers.get('signature');
  const input = inputText === null ? null : parseSignatureInput(inputText, SIGNATURE_LABEL);
  const signature = signatureText === null ? null : parseSignature(signatureText, SIGNATURE_LABEL);

  if (input === null || signature === null) {
    return { kind: 'refused', message: 'the request carries no signature' };
  }

  const created = findSignatureParam(input, 'created');
  const nonce = findSignatureParam(input, 'nonce');
  const issuer = findSignatureParam(input, 'keyid');

  if (
    typeof created !== 'number' ||
    typeof nonce !== 'string' ||
    nonce === '' ||
    typeof issuer !== 'string' ||
    issuer === '' ||
    findSignatureParam(input, 'alg') !== SIGNATURE_ALG
  ) {
    return {
      kind: 'refused',
      message: 'the signature lacks a created time, a nonce, a keyid or the ed25519 algorithm',
    };
  }

  const covered = new Set(
    input.components.map((component) => `${component.name}${component.isReq ? ';req' : ''}`),
  );

  const present = new Set([...headers.keys()].map((name) => name.toLowerCase()));

  const missing = buildRequestComponents(present)
    .map((component) => component.name)
    .filter((name) => !covered.has(name));

  if (missing.length > 0) {
    return { kind: 'refused', message: `the signature does not cover ${missing.join(', ')}` };
  }

  return {
    kind: 'claim',
    claim: { issuer, nonce, createdAtMs: created * 1000, input, signature },
  };
}
