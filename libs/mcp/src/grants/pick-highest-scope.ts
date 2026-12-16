import { hasScope } from '@impz/api';
import type { AccessGrant, Scope } from '@impz/api';

export function pickHighestScope(grants: readonly AccessGrant[]): Scope | null {
  return grants.reduce<Scope | null>(
    (highest, grant) =>
      highest === null || (hasScope(grant.scope, highest) && grant.scope !== highest)
        ? grant.scope
        : highest,
    null,
  );
}
