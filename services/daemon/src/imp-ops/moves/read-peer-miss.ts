import { SIGNATURE_LABEL } from '../../features/moves/trust/constants';
import { findSignatureParam } from '../../features/moves/trust/find-signature-param';
import { findSigningKey } from '../../features/moves/trust/find-signing-key';
import { parseSignature } from '../../features/moves/trust/parse-signature';
import { parseSignatureInput } from '../../features/moves/trust/parse-signature-input';
import type { SignedMessage } from '../../features/moves/trust/types';
import type { PeerSigner } from './peer-signer';

export interface PeerAnswer {
  readonly path: string;
  readonly issuer: string;
  readonly request: Readonly<SignedMessage>;
  readonly response: Response;
}

// Why the answer is not the expected issuer's answer to this request, or null when it is. The
// caller's check of the body's digest runs after the signature's fields and before its key.
export async function readPeerMiss(
  signer: Pick<PeerSigner, 'readIssuer'>,
  answer: Readonly<PeerAnswer>,
  readDigestMiss: () => string | null,
): Promise<string | null> {
  const response = answer.response;
  const inputText = response.headers.get('signature-input');
  const signatureText = response.headers.get('signature');
  const input = inputText === null ? null : parseSignatureInput(inputText, SIGNATURE_LABEL);
  const signature = signatureText === null ? null : parseSignature(signatureText, SIGNATURE_LABEL);

  if (input === null || signature === null) {
    return 'the answer carries no signature';
  }

  if (findSignatureParam(input, 'keyid') !== answer.issuer) {
    return `the answer is not signed by ${answer.issuer}`;
  }

  const covered = new Set(
    input.components.map((component) => `${component.name}${component.isReq ? ';req' : ''}`),
  );

  const missing = ['@status', 'content-digest', 'signature;req'].filter(
    (name) => !covered.has(name),
  );

  if (missing.length > 0) {
    return `the signature does not cover ${missing.join(', ')}`;
  }

  const digestMiss = readDigestMiss();

  if (digestMiss !== null) {
    return digestMiss;
  }

  const issuer = await signer.readIssuer(answer.issuer);

  if (issuer === null) {
    return `${answer.issuer} is not trusted here any more`;
  }

  const signingKey = findSigningKey(
    {
      message: { status: response.status, headers: response.headers },
      request: answer.request,
      input,
      signature,
    },
    issuer.keys,
  );

  return signingKey === null ? 'the signature does not match this request and answer' : null;
}
