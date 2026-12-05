import type { GrantAuthority } from '../db/create-checked-grant';
import { findTokenID } from './find-token-id';
import { formatPrincipal } from './format-principal';
import { hasAllGrant } from './has-all-grant';
import type { Principal } from './types';

// A principal with a grant on every imp may grant any secret, so it has no authority to check.
// Any other grants a secret only through its own list, by the token it holds.
export function findGrantAuthority(
  principal: Readonly<Principal>,
  secret: string,
): GrantAuthority | null {
  if (hasAllGrant(principal, 'manage')) {
    return null;
  }

  const entry = principal.grantable.find((each) => each.name === secret);
  const tokenId = findTokenID(principal);

  if (entry === undefined || tokenId === null) {
    throw new Error(`${formatPrincipal(principal)} reached a grant of ${secret} it may not make`);
  }

  return { tokenId, generation: entry.generation };
}
