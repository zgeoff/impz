import { buildRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';

// It tells a caller nothing of the earlier work, which the caller may no longer read
export function buildRetryConflictRefusal(retryKey: string): Refused {
  return buildRefused(
    'CONFLICT',
    `the retry key ${retryKey} was used before, with other input or for an imp that you can no longer read`,
    { kind: 'operation', name: retryKey },
  );
}
