import type { Refused } from '../../core/tables/refused';
import type { Log } from '../../core/tables/types';
import type { HostCheck } from '../../core/write-imp/ask';
import { createAuthProcedures } from './oauth/create-auth-procedures';
import type { ImpdMcpAuth } from './oauth/create-impd-mcp-auth';
import { createSignInRoutes } from './oauth/create-sign-in-routes';
import type { DashboardSessions } from './sessions/create-dashboard-sessions';
import type { EndedSessions } from './sessions/create-ended-sessions';
import { createSessionProcedures } from './sessions/create-session-procedures';
import type { SessionCookieNames, Tokens } from './types';

interface SignInDeps {
  readonly oauth: Pick<ImpdMcpAuth, 'admin' | 'server' | 'removeExpired' | 'recordEvent'>;
  readonly tokens: Tokens;
  readonly sessions: Pick<DashboardSessions, 'buildSession' | 'readSessions'>;
  readonly endedSessions: Pick<EndedSessions, 'end' | 'removeExpired'>;
  readonly cookieNames: SessionCookieNames;
  readonly transact: (check: HostCheck) => Promise<Refused | null>;
  readonly buildBadRequest: (message: string) => Error;
  readonly log: Log;
}

export function createSignIn(deps: Readonly<SignInDeps>) {
  return {
    name: 'sign-in',
    procedures: { auth: { ...createSessionProcedures(deps), ...createAuthProcedures(deps) } },
    routes: createSignInRoutes(deps),
    loops: [
      {
        name: 'expiry',
        everyMs: 3_600_000,
        run: async () => {
          await deps.endedSessions.removeExpired();
          await deps.oauth.removeExpired();
        },
      },
    ],
  } as const;
}
