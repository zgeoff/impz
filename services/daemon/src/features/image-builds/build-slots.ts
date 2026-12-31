import { buildRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';

const MAX_BUILDS = 4;

// a hint: nobody knows when a build ends
const RETRY_AFTER_S = 60;

export interface BuildSlots {
  // the function gives the slot back
  readonly claim: () => (() => void) | Refused;
}

export function createBuildSlots(max = MAX_BUILDS): BuildSlots {
  const running = { count: 0 };

  return {
    claim: () => {
      if (running.count >= max) {
        return buildRefused(
          'TOO_MANY_REQUESTS',
          `${String(max)} image builds are already uploading or running; try again in ${String(RETRY_AFTER_S)} s`,
          { retryAfterS: RETRY_AFTER_S },
        );
      }

      running.count += 1;

      return () => {
        running.count -= 1;
      };
    },
  };
}
