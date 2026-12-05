import type { ForkAuthority } from '../db/create-fork-grants';
import { findTokenID } from './find-token-id';
import { hasAllGrant } from './has-all-grant';
import type { Principal } from './types';

export function findForkAuthority(principal: Readonly<Principal>): ForkAuthority | null {
  return hasAllGrant(principal, 'manage')
    ? null
    : { tokenId: findTokenID(principal), grantable: principal.grantable };
}
