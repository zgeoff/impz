export const SESSION_COOKIE = 'imp_session';

// Over HTTPS. The browser takes a __Host- cookie only Secure, host-only and on
// /, so no other name under the domain, an imp's included, can set one.
export const SECURE_SESSION_COOKIE = '__Host-imp_session';

const SESSION_COOKIES: ReadonlySet<string> = new Set([SESSION_COOKIE, SECURE_SESSION_COOKIE]);

export function readSessionCookies(header: string | null): string[] {
  if (header === null) {
    return [];
  }

  return header
    .split(';')
    .map((pair) => pair.trim().split('='))
    .filter(([key]) => SESSION_COOKIES.has(key ?? ''))
    .map(([, ...value]) => value.join('='));
}

export function stripSessionCookie(header: string): string | null {
  // a browser sends the session to every port of the host, imps' ports
  // included, so it never goes on to an imp
  const kept = header
    .split(';')
    .map((pair) => pair.trim())
    .filter((pair) => pair !== '' && !SESSION_COOKIES.has(pair.split('=')[0] ?? ''));

  return kept.length === 0 ? null : kept.join('; ');
}
