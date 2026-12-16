import { isGrantMatching } from '@impz/api';
import type { AccessGrant, ImpAttributes } from '@impz/api';

// The ids of the imps that a manage grant reaches: the imps whose secret grants a token may
// withdraw when it stops holding the secret. A token with a manage grant on every imp holds no
// secrets, so it reaches none.
export function pickReachedImpIds(
  grants: readonly AccessGrant[],
  imps: readonly ImpAttributes[],
): string[] {
  const managing = grants.filter((grant) => grant.scope === 'manage');

  if (managing.some((grant) => grant.on === 'all')) {
    return [];
  }

  return imps
    .filter((imp) => managing.some((grant) => isGrantMatching(grant, imp)))
    .map((imp) => imp.id);
}
