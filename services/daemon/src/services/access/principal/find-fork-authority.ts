import { findTokenID } from '../../../platform/caller/find-token-id';
import type { Principal } from '../../../platform/caller/types';
import type { ForkAuthority } from '../../../platform/db/create-fork-grants';
import { hasAllGrant } from './has-all-grant';

export function findForkAuthority(principal: Readonly<Principal>): ForkAuthority | null {
  return hasAllGrant(principal, 'manage')
    ? null
    : { tokenId: findTokenID(principal), grantable: principal.grantable };
}
