import { createHash } from 'node:crypto';

// The Content-Digest field of a body: its SHA-256 (RFC 9530).
export function buildContentDigest(body: Uint8Array): string {
  return `sha-256=:${createHash('sha256').update(body).digest('base64')}:`;
}
