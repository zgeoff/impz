import { ROOT_TOKEN_ID } from '../../../platform/caller/constants';
import { findTokenID } from '../../../platform/caller/find-token-id';
import { formatPrincipal } from '../../../platform/caller/format-principal';
import type { Principal } from '../../../platform/caller/types';
import type { GrantAuthority } from '../../../platform/db/create-checked-grant';
import { hasAllGrant } from './has-all-grant';

// A principal with a grant on every imp may grant any secret, so its token has no list to match, but
// its row is still read. Any other grants a secret only through its own list, by the token it holds.
// A principal that holds no token row, such as the root token, has no authority to check.
export function findGrantAuthority(
  principal: Readonly<Principal>,
  secret: string,
): GrantAuthority | null {
  const tokenId = findTokenID(principal);

  if (hasAllGrant(principal, 'manage')) {
    return tokenId === null || tokenId === ROOT_TOKEN_ID ? null : { tokenId, generation: null };
  }

  const entry = principal.grantable.find((each) => each.name === secret);

  if (entry === undefined || tokenId === null) {
    throw new Error(`${formatPrincipal(principal)} reached a grant of ${secret} it may not make`);
  }

  return { tokenId, generation: entry.generation };
}
