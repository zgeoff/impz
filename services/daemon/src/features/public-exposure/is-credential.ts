import { timingSafeEqual } from 'node:crypto';
import { buildCredentialHash } from './build-credential-hash';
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

  // the user name as hashes too, so its length leaks no timing
  const isUser =
    exposure.auth !== 'basic' ||
    isSameHash(buildCredentialHash(presented.user ?? ''), buildCredentialHash(exposure.user ?? ''));

  const isSecret = isSameHash(buildCredentialHash(presented.secret), exposure.hash);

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

function isSameHash(left: string, right: string): boolean {
  const [leftBytes, rightBytes] = [Buffer.from(left, 'base64url'), Buffer.from(right, 'base64url')];

  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}
