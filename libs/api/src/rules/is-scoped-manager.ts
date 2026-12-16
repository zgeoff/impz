import type { AccessGrant } from '../schemas/access-grant-schema';

// A token may hold secret grants or add images only when it manages some imps and not every imp.
export function isScopedManager(grants: readonly AccessGrant[]): boolean {
  return (
    grants.some((grant) => grant.scope === 'manage') && !grants.some((grant) => grant.on === 'all')
  );
}
