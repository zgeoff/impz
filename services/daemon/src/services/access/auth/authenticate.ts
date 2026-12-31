import { createCallerLookup } from '../create-caller-lookup';
import { readCaller } from '../read-caller';
import type { CallerOptions } from '../types';
import { isAllowedAmbientRequest } from './is-allowed-ambient-request';
import { findBearer } from './token-store';
import type { AuthAnswer, Authenticator, CallerSources } from './types';

const callers = createApiCallerLookup();

export function authenticate(
  request: Request,
  sources: Readonly<CallerSources>,
  options: Readonly<CallerOptions>,
): Promise<AuthAnswer> {
  return callers.read(
    request,
    { listener: options.listener, inProcess: null },
    { sources, options },
  );
}

interface ApiCredentialFacts {
  readonly sources: Readonly<CallerSources>;
  readonly options: Readonly<CallerOptions>;
}

function createApiCallerLookup() {
  const lookup = createCallerLookup<ApiCredentialFacts>();

  lookup.addWayIn((facts) => createBearerAuthenticator(facts.sources));
  lookup.addWayIn((facts) => createAddedAuthenticator(facts.sources, facts.options));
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

function createAddedAuthenticator(
  sources: Readonly<Pick<CallerSources, 'waysIn'>>,
  options: Readonly<CallerOptions>,
): Authenticator {
  return {
    on: ['api', 'public'],
    authenticate: (request) =>
      readCaller(request, {
        listener: options.listener,
        inProcess: null,
        waysIn: sources.waysIn.map((build) => build(options)),
      }),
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
