import { join } from 'node:path';
import type { Config } from '../config';
import { createImpdMcpAuth } from '../features/sign-in/oauth/create-impd-mcp-auth';
import { createDashboardSessions } from '../features/sign-in/sessions/create-dashboard-sessions';
import { createLogouts } from '../features/sign-in/sessions/create-logouts';
import { createAuthorizedKeys } from '../platform/ssh/authorized-keys';
import type { Revocations } from '../services/access/auth/revocations';
import { loadTokenStore } from '../services/access/auth/token-store';
import type { AccessTables } from '../services/access/storage/types';
import type { TrustBundle } from './create-parts';
import type { ImpdDeps } from './impd-deps';

interface GrantRemoval {
  remove: (tokenID: string) => Promise<void>;
}

export async function loadImpdAccess(
  config: Config,
  deps: Readonly<ImpdDeps>,
  parts: Readonly<{
    hostId: string;
    trust: TrustBundle;
    accessTables: AccessTables;
    revocations: Revocations;
  }>,
) {
  const now = deps.clock.now;
  const revocations = parts.revocations;
  const authorizedKeys = createAuthorizedKeys(join(config.dataDir, 'ssh', 'authorized_keys'));

  // the OAuth server reads the tokens, so it opens after them, and a token's removal reaches it
  // through this holder
  const grants: GrantRemoval = { remove: () => Promise.resolve() };

  const tokens = await loadTokenStore({
    db: deps.db,
    accessTables: parts.accessTables,
    rootToken: deps.rootToken,
    now,
    hostId: parts.hostId,
    onRemove: revocations.revoke,
    onNarrow: revocations.end,
    removeGrants: (tokenID) => grants.remove(tokenID),
    isFileKey: authorizedKeys.probeListed,
  });

  const oauth = await createImpdMcpAuth({
    db: deps.db,
    tokens,
    revocations,
    config: config.publicMcp,
    now,
    hostId: parts.hostId,
  });

  grants.remove = oauth.removeTokenGrants;

  return {
    revocations,
    tokens,
    oauth,
    dashboardSessions: createDashboardSessions({ tokens, rootToken: deps.rootToken, now }),
    logouts: createLogouts(),
    trust: parts.trust,
    authorizedKeys,
  };
}

export type ImpdAccess = Readonly<Awaited<ReturnType<typeof loadImpdAccess>>>;
