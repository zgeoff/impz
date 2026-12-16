import type { Scope } from '@impz/api';
import type { Access } from '@zgeoff/mcp-auth';
import { findTokenID } from '../../platform/principal/find-token-id';
import { toLegacyGrants } from '../../platform/principal/to-legacy-grants';
import type { Principal } from '../../platform/principal/types';
import type { ImpLimits } from './imp-limits-schema';
import { pickGrantScope } from './pick-grant-scope';

type OAuthAccess = Extract<Access<Scope, ImpLimits>, { kind: 'oauth' }>;

// approver: the imp token that approved the grant, for a grant from before impd moved its grants
// to the shared OAuth server; null for a grant the owner's passkey approved.
export function buildOAuthCaller(
  access: Readonly<OAuthAccess>,
  approver: Readonly<Principal> | null,
  hostId: string,
): Principal | null {
  // With no scope left, the lowest scope would still read every imp the grant names; with no
  // limits, a null imps would reach every imp.
  if (access.scopes.length === 0 || access.limits === null) {
    return null;
  }

  const approverTokenId = approver === null ? null : findTokenID(approver);

  return {
    id: { iss: `host:${hostId}`, sub: `grant:${access.grantID}` },
    kind: 'oauth',
    display: `${access.clientName}/${access.grantID}`,
    leaseDisplay: `${access.clientName} via ${approver === null ? 'passkey' : approver.leaseDisplay}`,
    grants: toLegacyGrants({ scope: pickGrantScope(access.scopes), imps: access.limits.imps }),
    grantable: approver?.grantable ?? [],
    imageRefPrefix: null,
    credentialId: access.grantID,

    // the grant ends with the token that approved it, or when it is revoked itself
    revokedBy: [access.grantID, ...(approverTokenId === null ? [] : [approverTokenId])],
    expiresAt: approver?.expiresAt ?? null,
    impId: null,
    canOwn: true,
  };
}
