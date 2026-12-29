import { SIGNATURE_ALG } from '../../features/moves/trust/constants';
import { signMessage } from '../../features/moves/trust/sign-message';
import type { SignedMessage } from '../../features/moves/trust/types';
import type { PeerSigner } from './peer-signer';

// The headers of an answer with this host's signature added over its status, its Content-Digest and
// the signature of the request it answers. The headers already hold the Content-Digest.
export function signAnswerHeaders(
  signer: Readonly<Pick<PeerSigner, 'issuer' | 'sign' | 'now'>>,
  request: Readonly<SignedMessage>,
  answer: Readonly<{ status: number; headers: Headers }>,
): Headers {
  const signed = signMessage({
    message: { status: answer.status, headers: answer.headers },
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

  const headers = new Headers(answer.headers);

  headers.set('signature-input', signed.signatureInput);
  headers.set('signature', signed.signature);

  return headers;
}
