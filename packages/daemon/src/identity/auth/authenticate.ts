import { isAllowedOrigin } from '../../platform/http/is-allowed-origin';
import { readSession, readSessionCookies } from '../../platform/http/session-cookie';
import type { TailnetIdentities } from './create-tailnet-identities';
import { isAllowedAmbientRequest } from './is-allowed-ambient-request';
import type { KnownHosts } from './is-allowed-ambient-request';
import { runAuthenticators } from './run-authenticators';
import { findBearer } from './token-store';
import type { TokenStore } from './token-store';
import type { AuthAnswer, Authenticator } from './types';

export interface CallerSources {
  readonly tokens: TokenStore;
  readonly rootToken: string;
  readonly now: () => number;

  readonly tailnet: {
    readonly identities: TailnetIdentities;
    readonly knownHosts: KnownHosts;
  } | null;
}

export interface CallerOptions {
  readonly peer: string | null;

  readonly cookie: boolean;
}

// Tries a bearer token, then the dashboard session, then the tailnet peer, and takes the first
// answer that is not `absent`.
export function authenticate(
  request: Request,
  sources: Readonly<CallerSources>,
  options: Readonly<CallerOptions>,
): Promise<AuthAnswer> {
  return runAuthenticators(request, [
    createBearerAuthenticator(sources),
    createSessionAuthenticator(sources, options),
    createTailnetAuthenticator(sources, options),
  ]);
}

const ABSENT: AuthAnswer = { kind: 'absent' };

// A bearer header with an unknown or revoked secret is refused, and stops the chain.
function createBearerAuthenticator(sources: Readonly<CallerSources>): Authenticator {
  return {
    name: 'bearer',
    authenticate: (request) => {
      const bearer = findBearer(request.headers.get('authorization'));

      if (bearer === null) {
        return Promise.resolve(ABSENT);
      }

      const found = sources.tokens.findAuthenticated(bearer);

      if (found === null) {
        return Promise.resolve({
          kind: 'refused',
          message: 'the bearer token is unknown or revoked',
        });
      }

      return Promise.resolve({ kind: 'principal', ...found });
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
    name: 'session',
    authenticate: (request) => {
      if (!options.cookie || !isAllowedOrigin(request, { kind: 'same-origin' })) {
        return Promise.resolve(ABSENT);
      }

      const at = sources.now();

      // an imp's page can plant its own imp_session on a longer path, which the
      // browser sends first, so every session value is tried
      for (const value of readSessionCookies(request.headers.get('cookie'))) {
        const claim = readSession(value, sources.rootToken, at);
        const found = claim === null ? null : sources.tokens.findAuthenticatedById(claim.tokenId);

        if (claim !== null && found !== null) {
          return Promise.resolve({
            kind: 'principal',
            caller: { ...found.caller, kind: 'dashboard', expiresAt: claim.expiresAt },
            principal: { ...found.principal, kind: 'dashboard', expiresAt: claim.expiresAt },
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
    name: 'tailnet',
    authenticate: async (request) => {
      if (sources.tailnet === null || options.peer === null) {
        return ABSENT;
      }

      const hosts = await sources.tailnet.knownHosts.read();

      if (!isAllowedAmbientRequest(request, hosts)) {
        return ABSENT;
      }

      const found = await sources.tailnet.identities.resolve(options.peer);

      return found === null ? ABSENT : { kind: 'principal', ...found };
    },
  };
}
