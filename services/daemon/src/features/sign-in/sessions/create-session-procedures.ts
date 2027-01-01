import type { Handlers, OpenCall } from '../../../api/types';
import { buildRefused } from '../../../core/tables/refused';
import { findTokenID } from '../find-token-id';
import type { SessionCookieNames, Tokens } from '../types';
import type { DashboardSessions } from './create-dashboard-sessions';
import type { EndedSessions } from './create-ended-sessions';
import { buildClearedSessionCookies, buildSessionCookie } from './session-cookie';
import type { SessionCookie } from './session-cookie';

interface SessionProcedureDeps {
  readonly tokens: Pick<Tokens, 'authenticate'>;
  readonly sessions: Pick<DashboardSessions, 'buildSession' | 'readSessions'>;
  readonly endedSessions: Pick<EndedSessions, 'end'>;
  readonly cookieNames: SessionCookieNames;
}

type SessionProcedures = Pick<Handlers<'sign-in'>['auth'], 'login' | 'logout'>;

const CROSS_ORIGIN = buildRefused('FORBIDDEN', 'cross-origin');

export function createSessionProcedures(deps: Readonly<SessionProcedureDeps>): SessionProcedures {
  return {
    login: (input, call) => {
      if (!call.from.isSameOrigin) {
        return Promise.resolve(CROSS_ORIGIN);
      }

      const principal = deps.tokens.authenticate(input.token);
      const tokenId = principal === null ? null : findTokenID(principal);

      if (tokenId === null) {
        return Promise.resolve(buildRefused('UNAUTHORIZED', 'Unauthorized'));
      }

      const session = deps.sessions.buildSession(tokenId);

      writeCookie(call, buildSessionCookie(deps.cookieNames, session, call.from.isSecure));

      return Promise.resolve({});
    },
    logout: async (_input, call) => {
      if (!call.from.isSameOrigin) {
        return CROSS_ORIGIN;
      }

      // The browser keeps its cookie when this fails, so the person can try again.
      await deps.endedSessions.end(deps.sessions.readSessions(call.from.sessionCookies));

      for (const cookie of buildClearedSessionCookies(deps.cookieNames, call.from.isSecure)) {
        writeCookie(call, cookie);
      }

      return {};
    },
  };
}

function writeCookie(call: OpenCall, cookie: SessionCookie): void {
  call.setCookie(
    new Bun.Cookie({ name: cookie.name, value: cookie.value, ...cookie.options }).serialize(),
  );
}
