import type { Config } from '../config';
import { createImpdMcpAuth } from '../identity/oauth/create-impd-mcp-auth';
import type { TrustBundle } from '../identity/trust/create-trust-bundle';
import { createRevocations } from '../services/access/auth/revocations';
import { loadTokenStore } from '../services/access/auth/token-store';
import type { ImpdDeps } from './impd-deps';

interface GrantRemoval {
  remove: (tokenID: string) => Promise<void>;
}

export async function loadImpdAccess(
  config: Config,
  deps: Readonly<ImpdDeps>,
  isFileKey: (blob: Buffer) => boolean,
  parts: Readonly<{ hostId: string; trust: TrustBundle }>,
) {
  const now = deps.clock.now;
  const revocations = createRevocations();

  // the OAuth server reads the tokens, so it opens after them, and a token's removal reaches it
  // through this holder
  const grants: GrantRemoval = { remove: () => Promise.resolve() };

  const tokens = await loadTokenStore({
    db: deps.db,
    rootToken: deps.rootToken,
    now,
    hostId: parts.hostId,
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
    hostId: parts.hostId,
  });

  grants.remove = oauth.removeTokenGrants;

  return { revocations, tokens, oauth, trust: parts.trust };
}

export type ImpdAccess = Readonly<Awaited<ReturnType<typeof loadImpdAccess>>>;
