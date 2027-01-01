import type { RequestFacts } from '../../../api/types';
import { readCaller } from '../read-caller';
import { isAllowedAmbientRequest } from './is-allowed-ambient-request';
import type { AuthAnswer, CallerSources, WayIn } from './types';

export function authenticate(
  request: RequestFacts,
  sources: Readonly<CallerSources>,
): Promise<AuthAnswer> {
  return readCaller(request, [
    createBearerWayIn(sources),
    ...sources.waysIn,
    createTailnetWayIn(sources),
  ]);
}

const ABSENT: AuthAnswer = { kind: 'absent' };

// A bearer header with an unknown or revoked secret is refused, and stops the chain.
function createBearerWayIn(sources: Readonly<Pick<CallerSources, 'tokens'>>): WayIn {
  return {
    on: ['api'],
    authenticate: (request) => {
      if (request.bearer === null) {
        return Promise.resolve(ABSENT);
      }

      const found = sources.tokens.authenticate(request.bearer);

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

function createTailnetWayIn(sources: Readonly<Pick<CallerSources, 'tailnet'>>): WayIn {
  return {
    on: ['api'],
    authenticate: async (request) => {
      if (sources.tailnet === null || request.peerAddress === '') {
        return ABSENT;
      }

      const hosts = await sources.tailnet.knownHosts.read();

      if (!isAllowedAmbientRequest(request, hosts)) {
        return ABSENT;
      }

      const found = await sources.tailnet.identities.resolve(request.peerAddress);

      return found === null ? ABSENT : { kind: 'principal', principal: found };
    },
  };
}
