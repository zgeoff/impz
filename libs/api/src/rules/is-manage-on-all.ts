import type { AccessGrant } from '../schemas/access-grant-schema';
import type { Scope } from '../schemas/scope-schema';

interface HeldAccess {
  readonly scope: Scope;
  readonly imps: readonly string[] | null;

  // An identity from an impd before grants has none.
  readonly grants?: readonly AccessGrant[] | undefined;
}

// Whether the identity may manage every imp and the host: a manage grant on all imps, or, for one
// from before grants, scope manage with no imp patterns.
export function isManageOnAll(identity: Readonly<HeldAccess>): boolean {
  return identity.grants === undefined
    ? identity.scope === 'manage' && identity.imps === null
    : identity.grants.some((grant) => grant.scope === 'manage' && grant.on === 'all');
}
