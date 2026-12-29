import { hasScope } from '@impz/api';
import type { Scope } from '@impz/api';
import type { Principal } from '../../../platform/caller/types';

// Whether a grant on every imp reaches the scope, which is what a call that no grant on some imps
// can stand in for needs.
export function hasAllGrant(principal: Readonly<Pick<Principal, 'grants'>>, scope: Scope): boolean {
  return principal.grants.some((grant) => grant.on === 'all' && hasScope(grant.scope, scope));
}
