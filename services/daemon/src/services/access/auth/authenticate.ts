import { isAllowedOrigin } from '../../../platform/http/is-allowed-origin';
import { readSession, readSessionCookies } from '../../../platform/http/session-cookie';
import { createCallerLookup } from '../create-caller-lookup';
import { isAllowedAmbientRequest } from './is-allowed-ambient-request';
import { findBearer } from './token-store';
import type { AuthAnswer, Authenticator, CallerSources } from './types';

export interface CallerOptions {
  readonly peer: string | null;

  readonly cookie: boolean;
}

const callers = createApiCallerLookup();

// Tries a bearer token, then the dashboard session, then the tailnet peer, and takes the first
// answer that is not `absent`.
export function authenticate(
  request: Request,
  sources: Readonly<CallerSources>,
  options: Readonly<CallerOptions>,
): Promise<AuthAnswer> {
  return callers.read(request, { listener: 'api', inProcess: null }, { sources, options });
}

interface ApiCredentialFacts {
  readonly sources: Readonly<CallerSources>;
  readonly options: Readonly<CallerOptions>;
}

function createApiCallerLookup() {
  const lookup = createCallerLookup<ApiCredentialFacts>();

  lookup.addWayIn((facts) => createBearerAuthenticator(facts.sources));
  lookup.addWayIn((facts) => createSessionAuthenticator(facts.sources, facts.options));
  lookup.addWayIn((facts) => createTailnetAuthenticator(facts.sources, facts.options));

  return lookup;
}

const ABSENT: AuthAnswer = { kind: 'absent' };

// A bearer header with an unknown or revoked secret is refused, and stops the chain.
function createBearerAuthenticator(sources: Readonly<CallerSources>): Authenticator {
  return {
    on: ['api'],
    authenticate: (request) => {
      const bearer = findBearer(request.headers.get('authorization'));

      if (bearer === null) {
        return Promise.resolve(ABSENT);
      }

      const found = sources.tokens.authenticate(bearer);

      if (found === null) {
        return Promise.resolve({
          kind: 'refused',
          message: 'the bearer token is unknown or revoked',
        });
      }

      return Promise.resolve({ kind: 'principal', principal: found });
    },
  };
}

// imps serve pages on other ports of this host, which SameSite counts as the
// same site, so only a same-origin request may use the cookie
function createSessionAuthenticator(
  sources: Readonly<CallerSources>,
  options: Readonly<Pick<CallerOptions, 'cookie'>>,
): Authenticator {
  return {
    on: ['api'],
    authenticate: (request) => {
      if (!options.cookie || !isAllowedOrigin(request, { kind: 'same-origin' })) {
        return Promise.resolve(ABSENT);
      }

      const at = sources.now();

      // an imp's page can plant its own imp_session on a longer path, which the
      // browser sends first, so every session value is tried
      for (const value of readSessionCookies(request.headers.get('cookie'))) {
        const claim = readSession(value, sources.rootToken, at);
        const found = claim === null ? null : sources.tokens.findById(claim.tokenId);

        if (claim !== null && found !== null) {
          return Promise.resolve({
            kind: 'principal',
            principal: { ...found, kind: 'dashboard', expiresAt: claim.expiresAt },
          });
        }
      }

      return Promise.resolve(ABSENT);
    },
  };
}

function createTailnetAuthenticator(
  sources: Readonly<CallerSources>,
  options: Readonly<Pick<CallerOptions, 'peer'>>,
): Authenticator {
  return {
    on: ['api'],
    authenticate: async (request) => {
      if (sources.tailnet === null || options.peer === null) {
        return ABSENT;
      }

      const hosts = await sources.tailnet.knownHosts.read();

      if (!isAllowedAmbientRequest(request, hosts)) {
        return ABSENT;
      }

      const found = await sources.tailnet.identities.resolve(options.peer);

      return found === null ? ABSENT : { kind: 'principal', principal: found };
    },
  };
}
