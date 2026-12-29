import type { SignedMessage } from '../../features/moves/trust/types';
import type { PeerSigner } from './peer-signer';
import { signAnswerHeaders } from './sign-answer-headers';

// An answer whose body streams after the headers. The Content-Digest comes from the sha256 hex of
// the blob that the route names, known before a byte is read, so the signature goes out ahead of
// the body and nothing buffers it. The reader hashes the bytes it takes.
export function signPeerStream(
  signer: Readonly<Pick<PeerSigner, 'issuer' | 'sign' | 'now'>>,
  request: Readonly<SignedMessage>,
  response: Response,
  sha256Hex: string,
): Response {
  const headers = new Headers(response.headers);

  const digest = Buffer.from(sha256Hex, 'hex').toString('base64');

  headers.set('content-digest', `sha-256=:${digest}:`);

  const signed = signAnswerHeaders(signer, request, { status: response.status, headers });

  return new Response(response.body, { status: response.status, headers: [...signed] });
}
