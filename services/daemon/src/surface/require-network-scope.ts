import { buildForbiddenError } from '../platform/errors/build-not-found-error';
import { formatPrincipal } from '../platform/principal/format-principal';
import { hasAllGrant } from '../platform/principal/has-all-grant';
import type { Principal } from '../platform/principal/types';

// Putting an imp on a network lets it reach the imps on that network, so the principal needs
// `manage` on every imp, not only on the imp it creates.
export function requireNetworkScope(principal: Readonly<Principal>): void {
  if (!hasAllGrant(principal, 'manage')) {
    throw buildForbiddenError(
      `${formatPrincipal(principal)} is limited to some imps, so it cannot put an imp on a network`,
    );
  }
}
