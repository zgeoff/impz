import type { Caller } from './caller';
import { toLegacyGrants } from './to-legacy-grants';
import { toPrincipalId } from './to-principal-id';
import type { Principal } from './types';

// A caller from before grants, as the principal that decide() takes.
export function toPrincipal(caller: Readonly<Caller>, hostId: string): Principal {
  const id = (caller.principal === null ? null : toPrincipalId(caller.principal, hostId)) ?? {
    iss: `host:${hostId}`,
    sub: `${caller.kind}:${caller.name}`,
  };

  return {
    id,
    kind: caller.kind,
    display: caller.name,
    grants: toLegacyGrants(caller),
    grantable: caller.grantable,
    imageRefPrefix: caller.imageRefPrefix,
    credentialId: caller.tokenId ?? caller.grantId ?? caller.name,
    revokedBy: [caller.grantId, caller.tokenId].filter((each) => each !== null),
    expiresAt: caller.expiresAt,
    impId: null,
    canOwn: caller.principal !== null,
  };
}
