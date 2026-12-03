import { createHash } from 'node:crypto';

// impd's fingerprint of an SSH public key line: SHA256 of the key blob, in base64 with no padding.
// Returns null for a line that holds no key.
export function buildKeyFingerprint(line: string): string | null {
  const [type = '', data = ''] = line.trim().split(/\s+/u);

  if (!/^(?:ssh|ecdsa)-/u.test(type) || !/^[A-Za-z0-9+/]+={0,2}$/u.test(data)) {
    return null;
  }

  const blob = Buffer.from(data, 'base64');

  if (blob.length === 0) {
    return null;
  }

  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/u, '')}`;
}
