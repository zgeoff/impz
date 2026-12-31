import type { Refused } from '../../core/tables/refused';
import type { HostCheck } from '../../core/write-imp/ask';
import type { TokenStore } from '../../services/access/auth/token-store';
import { createAuthProcedures } from './oauth/create-auth-procedures';
import type { ImpdMcpAuth } from './oauth/create-impd-mcp-auth';
import type { DashboardSessions } from './sessions/create-dashboard-sessions';
import { createSessionProcedures } from './sessions/create-session-procedures';

interface SignInDeps {
  readonly oauth: Pick<ImpdMcpAuth, 'admin' | 'server'>;
  readonly tokens: Pick<TokenStore, 'authenticate' | 'findById'>;
  readonly sessions: Pick<DashboardSessions, 'buildSession'>;
  readonly transact: (check: HostCheck) => Promise<Refused | null>;

  // ends what every session of the dashboard has open
  readonly onLogout: () => void;
}

export function createSignIn(deps: Readonly<SignInDeps>) {
  return {
    name: 'sign-in',
    procedures: { auth: { ...createSessionProcedures(deps), ...createAuthProcedures(deps) } },
    loops: [
      {
        name: 'oauth-expiry',
        everyMs: 3_600_000,
        run: () => deps.oauth.admin.removeExpired(),
      },
    ],
  } as const;
}
