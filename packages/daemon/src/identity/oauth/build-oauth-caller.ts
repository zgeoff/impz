import type { Scope } from '@impz/api';
import type { Access } from '@zgeoff/mcp-auth';
import type { Authenticated } from '../../platform/principal/authenticated';
import type { Caller } from '../../platform/principal/caller';
import { toLegacyGrants } from '../../platform/principal/to-legacy-grants';
import type { ImpLimits } from './imp-limits-schema';
import { pickGrantScope } from './pick-grant-scope';

type OAuthAccess = Extract<Access<Scope, ImpLimits>, { kind: 'oauth' }>;

// approver: the imp token that approved the grant, for a grant from before impd moved its grants
// to the shared OAuth server; null for a grant the owner's passkey approved.
export function buildOAuthCaller(
  access: Readonly<OAuthAccess>,
  approver: Readonly<Caller> | null,
  hostId: string,
): Authenticated | null {
  // With no scope left, the lowest scope would still read every imp the grant names; with no
  // limits, a null imps would reach every imp.
  if (access.scopes.length === 0 || access.limits === null) {
    return null;
  }

  const shared = {
    kind: 'oauth',
    name: `${access.clientName}/${access.grantID}`,
    scope: pickGrantScope(access.scopes),
    imps: access.limits.imps,
    imageRefPrefix: null,
    grantId: access.grantID,
    principal: `grant:${access.grantID}`,
  } as const;

  const caller: Caller =
    approver === null
      ? {
          ...shared,
          grantable: [],
          tokenId: null,
          expiresAt: null,
          display: `${access.clientName} via passkey`,
        }
      : {
          ...shared,
          grantable: approver.grantable,
          tokenId: approver.tokenId,
          expiresAt: approver.expiresAt,
          display: `${access.clientName} via ${approver.display}`,
        };

  // the grant ends with the token that approved it, or when it is revoked itself
  const revokedBy = [access.grantID, ...(caller.tokenId === null ? [] : [caller.tokenId])];

  return {
    caller,
    principal: {
      id: { iss: `host:${hostId}`, sub: `grant:${access.grantID}` },
      kind: 'oauth',
      display: caller.name,
      grants: toLegacyGrants(caller),
      grantable: caller.grantable,
      imageRefPrefix: null,
      credentialId: access.grantID,
      revokedBy,
      expiresAt: caller.expiresAt,
      impId: null,
      canOwn: true,
    },
  };
}
