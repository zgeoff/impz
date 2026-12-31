import { isAllowedOrigin } from '../../../platform/http/is-allowed-origin';
import { readSessionCookies } from '../../../platform/http/session-cookie';
import type { TokenStore } from '../../../services/access/auth/token-store';
import type { AuthAnswer, WayIn } from '../../../services/access/auth/types';
import { SESSION_MAX_AGE_S, buildSessionValue, readSession } from './session-cookie';

interface SessionDeps {
  readonly tokens: Pick<TokenStore, 'findById'>;
  readonly rootToken: string;
  readonly now: () => number;
}

export interface DashboardSessions {
  readonly wayIn: WayIn;
  readonly buildSession: (tokenId: string) => string;
}

const ABSENT: AuthAnswer = { kind: 'absent' };

export function createDashboardSessions(deps: Readonly<SessionDeps>): DashboardSessions {
  return {
    // imps serve pages on other ports of this host, which SameSite counts as the
    // same site, so only a same-origin request may use the cookie
    wayIn: (options) => ({
      on: ['api'],
      authenticate: (request) => {
        if (!options.cookie || !isAllowedOrigin(request, { kind: 'same-origin' })) {
          return Promise.resolve(ABSENT);
        }

        const at = deps.now();

        // an imp's page can plant its own imp_session on a longer path, which the
        // browser sends first, so every session value is tried
        for (const value of readSessionCookies(request.headers.get('cookie'))) {
          const claim = readSession(value, deps.rootToken, at);
          const found = claim === null ? null : deps.tokens.findById(claim.tokenId);

          if (claim !== null && found !== null) {
            return Promise.resolve({
              kind: 'principal',
              principal: { ...found, kind: 'dashboard', expiresAt: claim.expiresAt },
            });
          }
        }

        return Promise.resolve(ABSENT);
      },
    }),
    buildSession: (tokenId) =>
      buildSessionValue(deps.rootToken, {
        tokenId,
        expiresAt: deps.now() + SESSION_MAX_AGE_S * 1000,
      }),
  };
}
