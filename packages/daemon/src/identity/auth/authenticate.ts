import type { Scope } from '@impz/api';
import type { Access } from '@zgeoff/mcp-auth';
import { isAllowedOrigin } from '../../platform/http/is-allowed-origin';
import { readSession, readSessionCookies } from '../../platform/http/session-cookie';
import type { Authenticated } from '../../platform/principal/authenticated';
import type { ImpLimits } from '../oauth/imp-limits-schema';
import type { TailnetIdentities } from './create-tailnet-identities';
import { isAllowedAmbientRequest } from './is-allowed-ambient-request';
import type { KnownHosts } from './is-allowed-ambient-request';
import { findBearer } from './token-store';
import type { TokenStore } from './token-store';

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

// `absent`: this way in was not tried, so the next one is. `refused`: it was tried and failed,
// which stops the chain. `principal`: it proved who is calling.
export type AuthAnswer =
  | { readonly kind: 'absent' }
  | { readonly kind: 'refused'; readonly message: string }
  | ({ readonly kind: 'principal' } & Authenticated);

export interface Authenticator {
  readonly name: string;
  readonly authenticate: (request: Request) => Promise<AuthAnswer>;
}

const ABSENT: AuthAnswer = { kind: 'absent' };

// Takes the first answer that is not `absent`, and answers `absent` when every authenticator does.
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

export async function runAuthenticators(
  request: Request,
  authenticators: readonly Authenticator[],
): Promise<AuthAnswer> {
  for (const authenticator of authenticators) {
    const answer = await authenticator.authenticate(request);

    if (answer.kind !== 'absent') {
      return answer;
    }
  }

  return ABSENT;
}

// A bearer header with an unknown or revoked secret is refused, and stops the chain.
export function createBearerAuthenticator(sources: Readonly<CallerSources>): Authenticator {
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
export function createSessionAuthenticator(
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

export function createTailnetAuthenticator(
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

// The public MCP route's OAuth server has already checked the bearer token and gives its access. A
// grant or approving token that went since is refused.
export function createOAuthAuthenticator(
  access: Access<Scope, ImpLimits>,
  readCaller: (access: Access<Scope, ImpLimits>) => Promise<Authenticated | null>,
): Authenticator {
  return {
    name: 'oauth',
    authenticate: async () => {
      const found = await readCaller(access);

      return found === null
        ? { kind: 'refused', message: 'the grant or its approving token is gone' }
        : { kind: 'principal', ...found };
    },
  };
}
