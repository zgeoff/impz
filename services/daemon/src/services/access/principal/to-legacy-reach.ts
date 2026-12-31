import { hasScope } from '@impz/api';
import type { AccessGrant, Scope } from '@impz/api';
import invariant from 'tiny-invariant';
import type { Principal } from '../../../platform/caller/types';

interface LegacyReach {
  readonly scope: Scope;
  readonly imps: readonly string[] | null;
}

// A principal's grants as the one scope and the imp name patterns that callers from before grants
// held: the highest scope among the grants, and null for patterns when a grant is on every imp.
// Every way in makes at least one grant.
export function toLegacyReach(principal: Readonly<Pick<Principal, 'grants'>>): LegacyReach {
  const scope = principal.grants.reduce<Scope | null>(
    (highest, grant) =>
      highest === null || !hasScope(highest, grant.scope) ? grant.scope : highest,
    null,
  );

  invariant(scope !== null, 'a principal has no grants');

  return {
    scope,
    imps: principal.grants.some((grant) => grant.on === 'all')
      ? null
      : principal.grants.flatMap((grant) => collectNames(grant)),
  };
}

function collectNames(grant: Readonly<AccessGrant>): readonly string[] {
  return grant.on === 'all' || grant.on === 'self' ? [] : (grant.on.names ?? []);
}
