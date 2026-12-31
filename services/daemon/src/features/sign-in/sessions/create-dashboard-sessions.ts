import { createHash } from 'node:crypto';
import { isAllowedOrigin } from '../../../platform/http/is-allowed-origin';
import { readSessionCookies } from '../../../platform/http/session-cookie';
import type { Revocations } from '../../../services/access/auth/revocations';
import type { TokenStore } from '../../../services/access/auth/token-store';
import type { AuthAnswer, WayIn } from '../../../services/access/auth/types';
import { SESSION_MAX_AGE_S, buildSessionValue, readSession } from './session-cookie';
import type { DashboardSession } from './types';

interface SessionDeps {
  readonly tokens: Pick<TokenStore, 'findById'>;
  readonly revocations: Pick<Revocations, 'isRevoked'>;
  readonly rootToken: string;
  readonly now: () => number;
}

export interface DashboardSessions {
  readonly wayIn: WayIn;
  readonly buildSession: (tokenId: string) => string;

  // the sessions among these cookie values that impd signed and that have not expired
  readonly readSessions: (values: readonly string[]) => readonly DashboardSession[];
}

interface SignedSession extends DashboardSession {
  readonly tokenId: string;
}

const ABSENT: AuthAnswer = { kind: 'absent' };

export function createDashboardSessions(deps: Readonly<SessionDeps>): DashboardSessions {
  const readSigned = (values: readonly string[]): readonly SignedSession[] => {
    const atMs = deps.now();

    return values.flatMap((value) => {
      const claim = readSession(value, deps.rootToken, atMs);

      return claim === null
        ? []
        : [{ id: buildSessionID(value), tokenId: claim.tokenId, expiresAtMs: claim.expiresAt }];
    });
  };

  return {
    // imps serve pages on other ports of this host, which SameSite counts as the
    // same site, so only a same-origin request may use the cookie
    wayIn: (options) => ({
      on: ['api'],
      authenticate: (request) => {
        if (!options.cookie || !isAllowedOrigin(request, { kind: 'same-origin' })) {
          return Promise.resolve(ABSENT);
        }

        const signed = readSigned(readSessionCookies(request.headers.get('cookie')));

        // an imp's page can plant its own imp_session on a longer path, which the
        // browser sends first, so every session value is tried
        for (const session of signed) {
          const found = deps.tokens.findById(session.tokenId);
          const isLive = () => !deps.revocations.isRevoked(session.id);

          if (found !== null && isLive()) {
            return Promise.resolve({
              kind: 'principal',
              principal: {
                ...found,
                kind: 'dashboard',
                expiresAt: session.expiresAtMs,
                revokedBy: [...found.revokedBy, session.id],
                ownCredential: { id: session.id, isLive },
              },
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
    readSessions: (values) =>
      readSigned(values).map((session) => ({
        id: session.id,
        expiresAtMs: session.expiresAtMs,
      })),
  };
}

function buildSessionID(value: string): string {
  return `dashboard:${createHash('sha256').update(value).digest('hex')}`;
}
