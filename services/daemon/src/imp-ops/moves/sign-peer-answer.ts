import { buildContentDigest } from '../../features/moves/trust/build-content-digest';
import type { SignedMessage } from '../../features/moves/trust/types';
import type { PeerSigner } from './peer-signer';
import { signAnswerHeaders } from './sign-answer-headers';

// The answer with a Content-Digest of its body and a signature of this host over its status, that
// digest and the signature of the request it answers, so the source can tell it from one that
// anything on the path made up.
export async function signPeerAnswer(
  signer: Readonly<Pick<PeerSigner, 'issuer' | 'sign' | 'now'>>,
  request: Readonly<SignedMessage>,
  response: Response,
): Promise<Response> {
  const buffer = await response.arrayBuffer();

  const bytes = new Uint8Array(buffer);
  const headers = new Headers(response.headers);

  headers.set('content-digest', buildContentDigest(bytes));

  const signed = signAnswerHeaders(signer, request, { status: response.status, headers });

  return new Response(bytes, { status: response.status, headers: [...signed] });
}
