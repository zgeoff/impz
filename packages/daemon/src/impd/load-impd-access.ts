import type { Config } from '../config';
import { createRevocations } from '../identity/auth/revocations';
import { loadTokenStore } from '../identity/auth/token-store';
import { createImpdMcpAuth } from '../identity/oauth/create-impd-mcp-auth';
import { createTrustBundle } from '../identity/trust/create-trust-bundle';
import { loadOrCreateHostKey } from '../identity/trust/load-or-create-host-key';
import type { ImpdDeps } from './impd-deps';

interface GrantRemoval {
  remove: (tokenID: string) => Promise<void>;
}

export async function loadImpdAccess(
  config: Config,
  deps: Readonly<ImpdDeps>,
  isFileKey: (blob: Buffer) => boolean,
  hostId: string,
) {
  const now = deps.now ?? Date.now;
  const revocations = createRevocations();

  // the OAuth server reads the tokens, so it opens after them, and a token's removal reaches it
  // through this holder
  const grants: GrantRemoval = { remove: () => Promise.resolve() };

  const tokens = await loadTokenStore({
    db: deps.db,
    rootToken: deps.rootToken,
    now,
    hostId,
    onRemove: revocations.revoke,
    removeGrants: (tokenID) => grants.remove(tokenID),
    isFileKey,
  });

  const oauth = await createImpdMcpAuth({
    db: deps.db,
    tokens,
    revocations,
    config: config.publicMcp,
    now,
    hostId,
  });

  grants.remove = oauth.removeTokenGrants;

  const hostKey = loadOrCreateHostKey(config.dataDir, hostId);

  const trust = createTrustBundle({
    db: deps.db,
    self: { issuer: hostKey.kid, key: hostKey },
    now,
  });

  return { revocations, tokens, oauth, trust };
}

export type ImpdAccess = Readonly<Awaited<ReturnType<typeof loadImpdAccess>>>;
