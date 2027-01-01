import type { Principal } from '../../api/types';
import { buildRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import { formatPrincipal } from './principal/format-principal';
import { hasAllGrant } from './principal/has-all-grant';

// Putting an imp on a network lets it reach the imps on that network, so the principal needs
// `manage` on every imp, not only on the imp it creates.
export function checkNetworkScope(principal: Readonly<Principal>): Refused | null {
  return hasAllGrant(principal, 'manage')
    ? null
    : buildRefused(
        'FORBIDDEN',
        `${formatPrincipal(principal)} is limited to some imps, so it cannot put an imp on a network`,
      );
}
