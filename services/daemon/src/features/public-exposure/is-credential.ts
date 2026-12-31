import { hashSecret } from '../../platform/secrets/hash-secret';
import { isSameDigest } from '../../platform/secrets/is-same-digest';
import type { Exposure } from './types';

// Whether the authorization header of a request proves its visitor.
export function isCredential(exposure: Exposure, authorization: string | null): boolean {
  if (exposure.auth === 'none') {
    return true;
  }

  const presented = parsePresented(exposure.auth, authorization);

  if (presented === null || exposure.hash === null) {
    return false;
  }

  // the user name as sha256 digests too, so its length leaks no timing
  const isUser =
    exposure.auth !== 'basic' ||
    isSameDigest(hashSecret(presented.user ?? ''), hashSecret(exposure.user ?? ''));

  const isSecret = isSameDigest(
    hashSecret(presented.secret),
    Buffer.from(exposure.hash, 'base64url'),
  );

  return isUser && isSecret;
}

interface Presented {
  readonly user: string | null;
  readonly secret: string;
}

function parsePresented(auth: 'token' | 'basic', authorization: string | null): Presented | null {
  const match = /^(?<scheme>\S+) +(?<value>\S+)$/u.exec(authorization?.trim() ?? '')?.groups;
  const scheme = match?.['scheme']?.toLowerCase();
  const value = match?.['value'];

  if (value === undefined) {
    return null;
  }

  if (auth === 'token') {
    return scheme === 'bearer' ? { user: null, secret: value } : null;
  }

  if (scheme !== 'basic') {
    return null;
  }

  const decoded = Buffer.from(value, 'base64').toString('utf8');
  const colon = decoded.indexOf(':');

  return colon === -1 ? null : { user: decoded.slice(0, colon), secret: decoded.slice(colon + 1) };
}
