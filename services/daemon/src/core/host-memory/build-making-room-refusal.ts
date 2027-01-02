import { buildRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';

// for a request that ran out of time while other imps went to sleep for it, which a retry may pass
export function buildMakingRoomRefusal(impName: string): Refused {
  return buildRefused(
    'SERVICE_UNAVAILABLE',
    `the host is still making room for ${impName}; try again`,
  );
}
