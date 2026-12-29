import { randomBytes } from 'node:crypto';
import { buildContentDigest } from '../../features/moves/trust/build-content-digest';
import { SIGNATURE_ALG } from '../../features/moves/trust/constants';
import { signMessage } from '../../features/moves/trust/sign-message';
import { buildRequestComponents } from './build-request-components';
import type { PeerSigner } from './peer-signer';

interface PeerRequestToSign {
  // POST unless the request says otherwise
  readonly method?: 'GET' | 'POST';
  readonly url: string;

  // the headers to send, without a signature; the ticket is among them
  readonly headers: Readonly<Record<string, string>>;
  readonly bytes?: Uint8Array | undefined;
}

// The headers to send for a request: the given ones, the digest of its body when it has one, and
// a signature of this host over the method, the URL and those headers, with a fresh nonce.
export function signPeerRequest(
  signer: Readonly<Pick<PeerSigner, 'issuer' | 'sign' | 'now'>>,
  request: Readonly<PeerRequestToSign>,
): Record<string, string> {
  const headers: Record<string, string> = {
    ...request.headers,
    ...(request.bytes !== undefined && { 'content-digest': buildContentDigest(request.bytes) }),
  };

  const present = new Set(Object.keys(headers).map((name) => name.toLowerCase()));

  const signed = signMessage({
    message: {
      method: request.method ?? 'POST',
      targetUri: request.url,
      headers: new Headers(headers),
    },
    request: null,
    components: buildRequestComponents(present),
    params: [
      ['created', Math.floor(signer.now() / 1000)],
      ['nonce', randomBytes(16).toString('base64url')],
      ['keyid', signer.issuer],
      ['alg', SIGNATURE_ALG],
    ],
    sign: signer.sign,
  });

  if (signed.kind === 'missing') {
    throw new Error(`cannot sign the request: it lacks ${signed.component}`);
  }

  return { ...headers, 'signature-input': signed.signatureInput, signature: signed.signature };
}
