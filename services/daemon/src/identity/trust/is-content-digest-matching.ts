import { createHash, timingSafeEqual } from 'node:crypto';
import { parseContentDigest } from './parse-content-digest';

// True when the Content-Digest field holds a SHA-256 of exactly these bytes.
export function isContentDigestMatching(header: string | null, body: Uint8Array): boolean {
  const digest = header === null ? undefined : parseContentDigest(header)?.get('sha-256');

  if (digest === undefined) {
    return false;
  }

  const actual = createHash('sha256').update(body).digest();

  return digest.length === actual.length && timingSafeEqual(digest, actual);
}
