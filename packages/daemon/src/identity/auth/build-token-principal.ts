import type { AccessGrant, Scope } from '@impz/api';
import type { GrantableSecret } from '../../platform/db/list-token-records';
import { toLegacyGrants } from '../../platform/principal/to-legacy-grants';
import type { Principal } from '../../platform/principal/types';

interface TokenPrincipalSource {
  readonly id: string;
  readonly name: string;
  readonly scope: Scope;
  readonly imps: readonly string[] | null;

  // absent or null for a token from before grants
  readonly grants?: readonly AccessGrant[] | null;
  readonly grantable: readonly GrantableSecret[];
  readonly imageRefPrefix: string | null;
}

// The principal of a token, whether its secret, a session or a bound key proves it; the proof
// changes the kind, and a key adds its own ID to revokedBy.
export function buildTokenPrincipal(
  token: Readonly<TokenPrincipalSource>,
  hostId: string,
): Principal {
  return {
    id: { iss: `host:${hostId}`, sub: `token:${token.id}` },
    kind: 'token',
    display: token.name,
    leaseDisplay: token.name,
    grants: token.grants ?? toLegacyGrants(token),
    grantable: token.grantable,
    imageRefPrefix: token.imageRefPrefix,
    credentialId: token.id,
    revokedBy: [token.id],
    expiresAt: null,
    impId: null,
    canOwn: true,
  };
}
