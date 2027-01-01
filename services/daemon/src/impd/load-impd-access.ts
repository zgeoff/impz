import { join } from 'node:path';
import { readErrorCode } from '../api/read-error-code';
import type { Config } from '../config';
import { createImpdMcpAuth } from '../features/sign-in/oauth/create-impd-mcp-auth';
import { createOAuthWayIn } from '../features/sign-in/oauth/create-oauth-way-in';
import { createDashboardSessions } from '../features/sign-in/sessions/create-dashboard-sessions';
import { createAuthorizedKeys } from '../platform/ssh/authorized-keys';
import { createApiAudit } from '../services/access/audit/api-audit';
import { createRevocations } from '../services/access/auth/revocations';
import { loadTokenStore } from '../services/access/auth/token-store';
import type { AccessTables } from '../services/access/storage/types';
import { buildImpdLog } from './build-impd-log';
import { buildOAuthDeps } from './build-oauth-deps';
import { CREDENTIAL_TOOLS } from './credential-tools';
import type { ImpdDeps } from './impd-deps';

interface GrantRemoval {
  remove: (tokenID: string) => Promise<void>;
}

// What tells callers apart, and keeps the record of what each one asked for
export async function loadImpdAccess(
  config: Config,
  deps: Readonly<ImpdDeps>,
  parts: Readonly<{
    hostId: string;
    accessTables: AccessTables;
  }>,
) {
  const now = deps.clock.now;
  const revocations = createRevocations();
  const authorizedKeys = createAuthorizedKeys(join(config.dataDir, 'ssh', 'authorized_keys'));

  // the OAuth server reads the tokens, so it opens after them, and a token's removal reaches it
  // through this holder
  const grants: GrantRemoval = { remove: () => Promise.resolve() };

  const tokens = await loadTokenStore({
    storage: parts.accessTables,
    tools: CREDENTIAL_TOOLS,
    rootToken: deps.rootToken,
    now,
    hostId: parts.hostId,
    onRemove: revocations.revoke,
    onNarrow: revocations.end,
    removeGrants: (tokenID) => grants.remove(tokenID),
    isFileKey: authorizedKeys.probeListed,
  });

  const oauth = await createImpdMcpAuth({
    ...buildOAuthDeps(deps.db),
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
    oauthWayIn: createOAuthWayIn(oauth),
    dashboardSessions: createDashboardSessions({
      tokens,
      revocations,
      rootToken: deps.rootToken,
      now,
    }),
    authorizedKeys,
    audit: createApiAudit({
      storage: parts.accessTables,
      background: deps.background,
      log: buildImpdLog('audit'),
      now,
      readErrorCode,
    }),
  };
}

export type ImpdAccess = Readonly<Awaited<ReturnType<typeof loadImpdAccess>>>;
