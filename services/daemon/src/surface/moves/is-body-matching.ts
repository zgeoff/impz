import { isContentDigestMatching } from '../../features/moves/trust/is-content-digest-matching';

// A request with a body must carry the digest of exactly those bytes. One with none carries no
// digest, so a digest cannot stand in for a body that went missing.
export function isBodyMatching(request: Request, body: Uint8Array | null): boolean {
  const digest = request.headers.get('content-digest');

  if (body === null || body.length === 0) {
    return digest === null;
  }

  return isContentDigestMatching(digest, body);
}
