import type { Caller } from '../../core/types';
import { formatPrincipal } from '../../platform/principal/format-principal';
import { isHostManager } from '../../platform/principal/is-host-manager';
import { isImpVisible } from '../../platform/principal/is-imp-visible';
import { toLegacyPrincipal } from '../../platform/principal/to-legacy-principal';
import { toPrincipalSub } from '../../platform/principal/to-principal-id';
import type { Principal } from '../../platform/principal/types';

// A request's principal as a feature sees it. A stored owner ID is the principal string from before
// principal IDs, so an older impd still matches it.
export function toCaller(principal: Readonly<Principal>, nowMs: number): Caller {
  return {
    name: formatPrincipal(principal),
    owner: principal.canOwn
      ? { storedID: toLegacyPrincipal(principal.id.sub), display: principal.leaseDisplay }
      : null,
    isHostManager: isHostManager(principal, nowMs),
    isOwnerOf: (storedID) => principal.canOwn && toPrincipalSub(storedID) === principal.id.sub,
    canReach: (imp, scope) => isImpVisible(principal, imp, scope, nowMs),
  };
}
