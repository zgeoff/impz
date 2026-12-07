import { SIGNATURE_LABEL } from '../../identity/trust/constants';
import { findSignatureParam } from '../../identity/trust/find-signature-param';
import { findSigningKey } from '../../identity/trust/find-signing-key';
import { isContentDigestMatching } from '../../identity/trust/is-content-digest-matching';
import { parseSignature } from '../../identity/trust/parse-signature';
import { parseSignatureInput } from '../../identity/trust/parse-signature-input';
import type { SignedMessage } from '../../identity/trust/types';
import type { PeerSigner } from './peer-signer';

interface PeerAnswer {
  readonly path: string;
  readonly issuer: string;
  readonly request: Readonly<SignedMessage>;
  readonly response: Response;
}

// Returns the answer, with its body read whole, when the expected issuer signed it for this
// request: the signature covers the status, the body's digest and the request's signature, and the
// body matches its digest. Throws with the miss otherwise.
export async function readPeerResponse(
  signer: Pick<PeerSigner, 'readIssuer'>,
  answer: Readonly<PeerAnswer>,
): Promise<Response> {
  const response = answer.response;

  const buffer = await response.arrayBuffer();

  const bytes = new Uint8Array(buffer);

  const miss = await readMiss(signer, answer, bytes);

  if (miss !== null) {
    throw new Error(`${answer.path}: ${describeStatus(response, bytes)}: ${miss}`);
  }

  return new Response(bytes, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

async function readMiss(
  signer: Pick<PeerSigner, 'readIssuer'>,
  answer: Readonly<PeerAnswer>,
  bytes: Uint8Array,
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

  if (!isContentDigestMatching(response.headers.get('content-digest'), bytes)) {
    return 'the body does not match its Content-Digest';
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

// what a refusal says, when the answer is a plain one of the older kind
function describeStatus(response: Response, bytes: Uint8Array): string {
  const text = new TextDecoder().decode(bytes.subarray(0, 300));

  return `the target answered ${String(response.status)}${text === '' ? '' : ` ${text}`}`;
}
