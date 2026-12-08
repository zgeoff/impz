import { isContentDigestMatching } from '../../identity/trust/is-content-digest-matching';
import { describePeerStatus } from './describe-peer-status';
import type { PeerSigner } from './peer-signer';
import { readPeerMiss } from './read-peer-miss';
import type { PeerAnswer } from './read-peer-miss';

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

  const miss = await readPeerMiss(signer, answer, () =>
    isContentDigestMatching(response.headers.get('content-digest'), bytes)
      ? null
      : 'the body does not match its Content-Digest',
  );

  if (miss !== null) {
    throw new Error(`${answer.path}: ${describePeerStatus(response, bytes)}: ${miss}`);
  }

  return new Response(bytes, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
