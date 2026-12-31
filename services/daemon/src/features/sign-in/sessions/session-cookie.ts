import { SECURE_SESSION_COOKIE, SESSION_COOKIE } from '../../../platform/http/session-cookie';
import { isValidSignature } from '../../../platform/secrets/is-valid-signature';
import { sign } from '../../../platform/secrets/sign';

export const SESSION_MAX_AGE_S = 30 * 24 * 60 * 60;
const VERSION = 'v2';

export interface SessionClaim {
  readonly tokenId: string;
  readonly expiresAt: number;
}

export function buildSessionValue(rootToken: string, claim: Readonly<SessionClaim>): string {
  const expiry = String(claim.expiresAt);

  return `${VERSION}.${claim.tokenId}.${expiry}.${buildSignature(rootToken, claim.tokenId, expiry)}`;
}

export function readSession(value: string, rootToken: string, nowMs: number): SessionClaim | null {
  const [version, tokenId, expiry, signature, ...rest] = value.split('.');

  if (
    version !== VERSION ||
    tokenId === undefined ||
    expiry === undefined ||
    signature === undefined ||
    rest.length > 0
  ) {
    return null;
  }

  if (!/^\d+$/u.test(expiry) || Number(expiry) <= nowMs) {
    return null;
  }

  return isValidSignature(
    buildSessionKey(rootToken),
    buildSignedText(tokenId, expiry),
    signature,
    'base64url',
  )
    ? { tokenId, expiresAt: Number(expiry) }
    : null;
}

export interface SessionCookie {
  readonly name: string;
  readonly value: string;
  readonly options: {
    readonly path: '/';
    readonly maxAge: number;
    readonly httpOnly: true;
    readonly sameSite: 'strict';
    readonly secure: boolean;
  };
}

export function buildSessionCookie(value: string, secure: boolean): SessionCookie {
  return buildCookie(value, SESSION_MAX_AGE_S, secure);
}

export function buildClearedSessionCookies(secure: boolean): readonly SessionCookie[] {
  // a session set over plain HTTP reaches the HTTPS origin too, and over HTTP
  // a browser neither sets nor clears a __Host- cookie
  return secure
    ? [buildCookie('', 0, false), buildCookie('', 0, true)]
    : [buildCookie('', 0, false)];
}

function buildCookie(value: string, maxAgeS: number, secure: boolean): SessionCookie {
  return {
    name: secure ? SECURE_SESSION_COOKIE : SESSION_COOKIE,
    value,
    options: { path: '/', maxAge: maxAgeS, httpOnly: true, sameSite: 'strict', secure },
  };
}

function buildSignature(rootToken: string, tokenId: string, expiry: string): string {
  return sign(buildSessionKey(rootToken), buildSignedText(tokenId, expiry)).toString('base64url');
}

function buildSignedText(tokenId: string, expiry: string): string {
  return `imp-session-${VERSION}.${tokenId}.${expiry}`;
}

// a key of its own, derived from the root token, so the MAC never keys on
// the token itself
function buildSessionKey(rootToken: string): Buffer {
  return sign(rootToken, 'imp-session-key');
}
