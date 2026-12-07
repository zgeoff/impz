import type { AccessGrant } from '@impz/api';
import { isGrantCovering } from './is-grant-covering';

// The first wanted grant that none of the caller's grants covers, or null when each is covered.
export function pickUncoveredGrant(
  own: readonly AccessGrant[],
  wanted: readonly AccessGrant[],
): AccessGrant | null {
  return wanted.find((grant) => !own.some((held) => isGrantCovering(held, grant))) ?? null;
}
