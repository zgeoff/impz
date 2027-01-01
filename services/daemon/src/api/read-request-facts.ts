import { findHostName } from '../platform/http/find-host-name';
import { isAllowedOrigin } from '../platform/http/is-allowed-origin';
import { readSessionCookies } from '../platform/http/session-cookie';
import type { Caller, RequestFacts } from './types';

interface RequestSource {
  readonly listener: RequestFacts['listener'];
  readonly peerAddress: string | null;
  readonly takesCookies: boolean;
  readonly inProcess?: Caller;
}

// RFC 9110 reads the scheme in any case.
const BEARER_PATTERN = /^Bearer (?<token>.+)$/iu;

export function readRequestFacts(request: Request, source: Readonly<RequestSource>): RequestFacts {
  const authorization = request.headers.get('authorization');

  const takesCookies =
    source.takesCookies && source.listener === 'api' && source.inProcess === undefined;

  const cookies = takesCookies ? readSessionCookies(request.headers.get('cookie')) : [];

  return Object.freeze({
    listener: source.listener,
    path: new URL(request.url).pathname,
    host: findHostName(request.headers.get('host')),
    hasAuthorization: authorization !== null,
    bearer: authorization?.match(BEARER_PATTERN)?.groups?.['token'] ?? null,
    sessionCookies: Object.freeze(cookies),
    takesCookies,
    isSameOrigin: isAllowedOrigin(request, { kind: 'same-origin' }),
    isAmbientOrigin: isAllowedOrigin(request, { kind: 'ambient' }),
    isSecure: isSecureRequest(request),
    peerAddress: source.peerAddress ?? '',
    inProcess: source.inProcess ?? null,
  });
}

// A TLS front such as tailscale serve sets x-forwarded-proto, but any client can send that header,
// so it only adds Secure to a cookie and never decides what a request may do.
function isSecureRequest(request: Request): boolean {
  return (
    new URL(request.url).protocol === 'https:' ||
    request.headers.get('x-forwarded-proto') === 'https'
  );
}
