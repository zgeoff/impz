import type { Principal } from '../../platform/caller/types';

// The ID of the token behind a token principal, or behind the dashboard session that a token
// opened. Any other principal has none: an SSH key's credential is the key, and an OAuth grant's
// is the grant.
export function findTokenID(
  principal: Readonly<Pick<Principal, 'kind' | 'credentialId'>>,
): string | null {
  return principal.kind === 'token' || principal.kind === 'dashboard'
    ? principal.credentialId
    : null;
}
