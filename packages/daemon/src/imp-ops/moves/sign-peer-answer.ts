import { buildContentDigest } from '../../identity/trust/build-content-digest';
import { SIGNATURE_ALG } from '../../identity/trust/constants';
import { signMessage } from '../../identity/trust/sign-message';
import type { SignedMessage } from '../../identity/trust/types';
import type { PeerSigner } from './peer-signer';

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

  const signed = signMessage({
    message: { status: response.status, headers },
    request,
    components: [
      { name: '@status', isReq: false },
      { name: 'content-digest', isReq: false },
      { name: 'signature', isReq: true },
    ],
    params: [
      ['created', Math.floor(signer.now() / 1000)],
      ['keyid', signer.issuer],
      ['alg', SIGNATURE_ALG],
    ],
    sign: signer.sign,
  });

  if (signed.kind === 'missing') {
    throw new Error(`cannot sign the answer: it lacks ${signed.component}`);
  }

  headers.set('signature-input', signed.signatureInput);
  headers.set('signature', signed.signature);

  return new Response(bytes, { status: response.status, headers });
}
