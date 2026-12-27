import { isAllowedOrigin } from '../platform/http/is-allowed-origin';
import { readSessionCookies } from '../platform/http/session-cookie';
import type { Caller, RequestFacts } from './types';

interface RequestSource {
  readonly listener: RequestFacts['listener'];
  readonly peerAddress: string | null;
  readonly takesCookies: boolean;
  readonly inProcess?: Caller;
}

export function readRequestFacts(request: Request, source: Readonly<RequestSource>): RequestFacts {
  const isSameOrigin = isAllowedOrigin(request, { kind: 'same-origin' });
  const authorization = request.headers.get('authorization');

  const takesCookies =
    source.takesCookies && source.listener === 'api' && source.inProcess === undefined;

  const cookies = takesCookies ? readSessionCookies(request.headers.get('cookie')) : [];

  return Object.freeze({
    listener: source.listener,
    bearer: authorization?.match(/^Bearer (?<token>.+)$/iu)?.groups?.['token'] ?? null,
    sessionCookies: Object.freeze(cookies),
    takesCookies,
    isSameOrigin,
    peerAddress: source.peerAddress ?? '',
    inProcess: source.inProcess ?? null,
  });
}
